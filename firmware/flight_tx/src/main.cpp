#include <Arduino.h>
#include <SPI.h>
#include <Wire.h>
#include <RadioLib.h>
#include <LSM6DS3.h>
#include <Adafruit_SPIFlash.h>
#include "afh_protocol.h"

#ifndef USB_PRODUCT
#define USB_PRODUCT "Flight-TX"
#endif
constexpr const char* DEVICE_NAME = USB_PRODUCT;

// ============================================================================
// Hardware Configuration & RF Switch Toggle
// ============================================================================
// Set to 1 to use D5 as the external RF switch control pin (standard Wio-SX1262 XIAO).
// Set to 0 to use SX1262 DIO2 as the RF switch control.
#define USE_EXTERNAL_RF_SWITCH 1

// Wio-SX1262 XIAO Header Pinout (Standard SPI bus, isolated from hardware QSPI)
constexpr uint8_t LORA_SCK   = D8;
constexpr uint8_t LORA_MISO  = D9;
constexpr uint8_t LORA_MOSI  = D10;
constexpr uint8_t LORA_NSS   = D4;
constexpr uint8_t LORA_DIO1  = D1;
constexpr uint8_t LORA_NRST  = D2;
constexpr uint8_t LORA_BUSY  = D3;
constexpr uint8_t LORA_RF_SW = D5;

// ============================================================================
// LoRa Radio Parameters (902–928 MHz US ISM, AFH across 16 channels)
// ============================================================================
constexpr float   LORA_FREQ_MHZ   = 915.0f;   // Initial anchor & image-cal band
constexpr float   LORA_BW_KHZ     = 500.0f;   // 500.0 kHz DTS active PHY (~23.1 ms ToA -> 25 Hz)
constexpr uint8_t LORA_SF         = 7;
constexpr uint8_t LORA_CR         = 5;        // 4/5 coding rate
constexpr int8_t  LORA_POWER_DBM  = 22;
constexpr float   LORA_TCXO_VOLTS = 1.8f;

// ============================================================================
// Dual-Rate Pipeline Timing & Standby Mode
// ============================================================================
constexpr uint32_t IMU_INTERVAL_US         = 10000; // 100 Hz (10 ms) in Active Mode
constexpr uint8_t  LORA_TX_DIVIDER         = 4;     // 100 Hz / 4 = 25.0 Hz (40 ms AFH slot)
constexpr uint32_t STANDBY_IDLE_TIMEOUT_MS = 60000; // Enter standby after 60s stationary
constexpr uint32_t STANDBY_BEACON_MS       = 5000;  // 0.2 Hz low-power heartbeat beacon in standby
constexpr float    STANDBY_WAKE_ACCEL_G    = 0.35f; // | |a| - 1g | >= 0.35g wakes immediately
constexpr float    STANDBY_WAKE_GYRO_DPS   = 12.0f; // |gyro| >= 12 dps wakes immediately

// ============================================================================
// QSPI Flash Log Layout (FlashRecord is defined in afh_protocol.h)
// ============================================================================
constexpr uint32_t FLASH_PAGE_SIZE    = 256;
constexpr uint32_t FLASH_SECTOR_SIZE  = 4096;
constexpr uint32_t RECORDS_PER_PAGE   = FLASH_PAGE_SIZE / sizeof(FlashRecord); // 8
constexpr uint32_t LOG_START_ADDR     = 0x001000; // Reserve sector 0 (4 KB) for future metadata

// ============================================================================
// Peripherals & Globals
// ============================================================================
SX1262 radio = new Module(LORA_NSS, LORA_DIO1, LORA_NRST, LORA_BUSY);
LSM6DS3 imu(I2C_MODE, 0x6A);

// Dedicated hardware QSPI peripheral on nRF52840 (completely isolated from D8-D10 SPI)
Adafruit_FlashTransport_QSPI flashTransport;
Adafruit_SPIFlash flash(&flashTransport);

// Puya P25Q16H 2 MB QSPI Flash on Seeed XIAO nRF52840 Sense (JEDEC ID: 0x85 0x60 0x15)
static const SPIFlash_Device_t P25Q16H_DEV = {
    .total_size = (1UL << 21),
    .start_up_time_us = 5000,
    .manufacturer_id = 0x85,
    .memory_type = 0x60,
    .capacity = 0x15,
    .max_clock_speed_mhz = 55,
    .quad_enable_bit_mask = 0x02,
    .has_sector_protection = false,
    .supports_fast_read = true,
    .supports_qspi = true,
    .supports_qspi_writes = true,
    .write_status_register_split = false,
    .single_status_byte = false,
    .is_fram = false,
};

volatile bool radioIrqFlag = false;
bool radioReady = false;
bool imuReady   = false;
bool flashReady = false;

uint32_t flashTotalBytes = 0;
uint32_t flashWriteAddr  = LOG_START_ADDR;
uint32_t flashRecordCount = 0;

FlashRecord pageBuffer[RECORDS_PER_PAGE];
uint8_t     pageBufIdx = 0;

uint32_t nextSampleUs    = 0;
uint32_t packetCounter   = 0;
uint8_t  loraDivCounter  = 0;

bool     inStandby          = false;
bool     inRecovery         = false;
bool     autoStandbyEnabled = true;
bool     flightDetected     = false;
uint8_t  launchStreak       = 0;
uint32_t lastMotionMs       = 0;
uint32_t stillSinceMs       = 0;
uint32_t lastBeaconMs       = 0;
uint32_t recoveryEnteredMs  = 0;
uint8_t  recoveryChId       = RECOVERY_DEFAULT_CH; // Actual ch ID 0..15
uint8_t  preferredRecoveryCh = RECOVERY_DEFAULT_CH;
bool     preferredRecUserSet = false;
uint32_t recoveryBeaconCnt  = 0;

// Forward declarations for bidirectional LoRa handlers
void flushFlashPageBuffer();
void processSerialCommands();
void enterRecoveryMode();
void exitRecoveryMode();
void enterStandby();
void exitStandby();

// Frozen GPS fix cache (populated once GPS UART is wired; frozen upon landing
// so GPS can be powered down while Recovery Mode keeps broadcasting coordinates)
struct CachedGpsFix {
    int32_t  lat_e7       = 0;
    int32_t  lon_e7       = 0;
    int32_t  alt_mm       = 0;
    uint8_t  sats         = 0;
    bool     valid        = false;
    uint32_t fixTimestampMs = 0;
};
CachedGpsFix lastGpsFix;

// Adaptive Frequency Hopping (AFH) state
enum RadioPhase : uint8_t {
    RADIO_IDLE,
    RADIO_TX_ACTIVE,
    RADIO_SENSE_NEXT,
    RADIO_SENSE_REPROBE,
    RADIO_CMD_LISTEN
};

RadioPhase radioPhase        = RADIO_IDLE;
uint16_t   afhChannelMask     = AFH_ALL_CHANNELS_MASK;
uint16_t   afhTxCleanMask     = AFH_ALL_CHANNELS_MASK;
uint16_t   afhGsCleanMask     = AFH_ALL_CHANNELS_MASK;
uint16_t   afhPendingMask     = AFH_ALL_CHANNELS_MASK;
uint8_t    afhMaskCommitDelay = 0;
uint8_t    afhMaskEpoch       = 0;
uint8_t    afhCurHopIdx       = 0;
uint8_t    afhNextHopIdx      = 1;
uint8_t    afhAfterNextHopIdx = 2;
float      afhNoiseFloorDbm[AFH_NUM_CHANNELS] = {
    -115.0f, -115.0f, -115.0f, -115.0f,
    -115.0f, -115.0f, -115.0f, -115.0f,
    -115.0f, -115.0f, -115.0f, -115.0f,
    -115.0f, -115.0f, -115.0f, -115.0f
};
uint8_t    afhBadStreak[AFH_NUM_CHANNELS]  = {};
uint8_t    afhGoodStreak[AFH_NUM_CHANNELS] = {};
uint32_t   afhHopCount      = 0;
uint8_t    afhReprobeCursor = 0;

uint8_t    senseHopIdx      = 0;
uint8_t    senseSamples     = 0;
float      senseBuf[AFH_RSSI_SAMPLE_COUNT] = {};
uint32_t   senseTimerUs     = 0;
uint32_t   txStartMs        = 0;

// Bidirectional command window state (zero overhead while in-flight)
bool       cmdWindowPending = false;
bool       skipNextTxSlot   = false;
uint32_t   cmdListenEndMs   = 0;
uint8_t    lastHandledCmdId = 0xFF;
bool       cmdIdInitialized = false;

String serialCmdBuf;

// ============================================================================
// Helpers: 3-Sample Median Spike Filter (CRC-16 in afh_protocol.h)
// ============================================================================
inline float median3(float a, float b, float c) {
    if ((a <= b && b <= c) || (c <= b && b <= a)) return b;
    if ((b <= a && a <= c) || (c <= a && a <= b)) return a;
    return c;
}

struct ImuMedianFilter {
    float buf[6][3] = {};
    uint8_t idx = 0;
    uint8_t count = 0;

    void apply(float& ax, float& ay, float& az, float& gx, float& gy, float& gz) {
        buf[0][idx] = ax;
        buf[1][idx] = ay;
        buf[2][idx] = az;
        buf[3][idx] = gx;
        buf[4][idx] = gy;
        buf[5][idx] = gz;
        idx = (idx + 1) % 3;
        if (count < 3) {
            count++;
            return;
        }
        ax = median3(buf[0][0], buf[0][1], buf[0][2]);
        ay = median3(buf[1][0], buf[1][1], buf[1][2]);
        az = median3(buf[2][0], buf[2][1], buf[2][2]);
        gx = median3(buf[3][0], buf[3][1], buf[3][2]);
        gy = median3(buf[4][0], buf[4][1], buf[4][2]);
        gz = median3(buf[5][0], buf[5][1], buf[5][2]);
    }
};

ImuMedianFilter imuSpikeFilter;

// ============================================================================
// Radio ISR & Adaptive Frequency Hopping (AFH) Engine
// ============================================================================
void onRadioDio1() {
    radioIrqFlag = true;
}

void sendAckPacket(uint8_t cmdId, uint8_t cmdType, uint8_t status, float freqMhz, bool useRecoveryPhy) {
    uint32_t usedBytes = (flashWriteAddr > LOG_START_ADDR) ? (flashWriteAddr - LOG_START_ADDR) : 0;
    usedBytes += pageBufIdx * sizeof(FlashRecord);
    uint32_t totalRecs = flashRecordCount + pageBufIdx;
    uint16_t totalChunks = static_cast<uint16_t>((totalRecs + LORA_DUMP_RECS_PER_CHUNK - 1) / LORA_DUMP_RECS_PER_CHUNK);

    AckPacket ack{};
    ack.sync0         = TELEM_SYNC_0;
    ack.sync1         = ACK_SYNC_1;
    ack.cmd_id        = cmdId;
    ack.cmd_type      = cmdType;
    ack.status        = status;
    ack.rec_ch        = inRecovery ? recoveryChId : preferredRecoveryCh;
    ack.flash_records = totalRecs;
    ack.flash_used    = usedBytes;
    ack.total_chunks  = totalChunks;
    ack.crc16         = computeCrc16(
        reinterpret_cast<const uint8_t*>(&ack),
        sizeof(AckPacket) - sizeof(uint16_t)
    );

    radio.standby();
    if (useRecoveryPhy) {
        radio.setBandwidth(RECOVERY_LORA_BW_KHZ);
        radio.setSpreadingFactor(RECOVERY_LORA_SF);
        radio.setCodingRate(RECOVERY_LORA_CR);
        radio.setOutputPower(RECOVERY_LORA_POWER_DBM);
    } else {
        radio.setBandwidth(LORA_BW_KHZ);
        radio.setSpreadingFactor(LORA_SF);
        radio.setCodingRate(LORA_CR);
        radio.setOutputPower(LORA_POWER_DBM);
    }
    radio.setFrequency(freqMhz, true);
    radioIrqFlag = false;
    radio.transmit(reinterpret_cast<uint8_t*>(&ack), sizeof(AckPacket));
    radioIrqFlag = false;
}

void performSmartFlashErase() {
    pageBufIdx = 0;
    if (!flashReady) {
        return;
    }
    uint32_t usedBytes = (flashWriteAddr > LOG_START_ADDR) ? (flashWriteAddr - LOG_START_ADDR) : 0;
    uint32_t firstSector = LOG_START_ADDR / FLASH_SECTOR_SIZE;
    uint32_t sectorsUsed = (usedBytes + FLASH_SECTOR_SIZE - 1) / FLASH_SECTOR_SIZE;

    if (sectorsUsed == 0) {
        flashWriteAddr = LOG_START_ADDR;
        flashRecordCount = 0;
        return;
    }
    if (sectorsUsed <= 64) {
        for (uint32_t s = 0; s < sectorsUsed; ++s) {
            flash.eraseSector(firstSector + s);
            flash.waitUntilReady();
        }
    } else {
        flash.eraseChip();
        flash.waitUntilReady();
    }
    flashWriteAddr = LOG_START_ADDR;
    flashRecordCount = 0;
}

void runLoraFlashDump(uint16_t startChunk, float dumpFreqMhz, bool wasRecovery) {
    flushFlashPageBuffer();
    uint32_t totalRecs = flashRecordCount;
    uint16_t totalChunks = static_cast<uint16_t>((totalRecs + LORA_DUMP_RECS_PER_CHUNK - 1) / LORA_DUMP_RECS_PER_CHUNK);
    if (!flashReady || totalChunks == 0 || startChunk >= totalChunks) {
        return;
    }

    // Switch to fast SF7 / 250 kHz for high-speed LoRa transfer
    radio.standby();
    radio.setBandwidth(LORA_BW_KHZ);
    radio.setSpreadingFactor(LORA_SF);
    radio.setCodingRate(LORA_CR);
    radio.setOutputPower(LORA_POWER_DBM);
    radio.setFrequency(dumpFreqMhz, true);

    bool aborted = false;
    for (uint16_t chunkIdx = startChunk; chunkIdx < totalChunks && !aborted; ++chunkIdx) {
        processSerialCommands();

        DumpChunkPacket cp{};
        cp.sync0        = TELEM_SYNC_0;
        cp.sync1        = DUMP_SYNC_1;
        cp.chunk_idx    = chunkIdx;
        cp.total_chunks = totalChunks;
        cp.flags        = 0;

        uint32_t firstRecIdx = static_cast<uint32_t>(chunkIdx) * LORA_DUMP_RECS_PER_CHUNK;
        uint32_t remaining = totalRecs - firstRecIdx;
        uint8_t count = (remaining > LORA_DUMP_RECS_PER_CHUNK)
            ? LORA_DUMP_RECS_PER_CHUNK
            : static_cast<uint8_t>(remaining);
        cp.rec_count = count;

        for (uint8_t i = 0; i < count; ++i) {
            uint32_t recIdx = firstRecIdx + i;
            uint32_t pageIdx = recIdx / RECORDS_PER_PAGE;
            uint32_t slotIdx = recIdx % RECORDS_PER_PAGE;
            uint32_t addr = LOG_START_ADDR + pageIdx * FLASH_PAGE_SIZE + slotIdx * sizeof(FlashRecord);
            flash.readBuffer(addr, reinterpret_cast<uint8_t*>(&cp.recs[i]), sizeof(FlashRecord));
        }

        cp.crc16 = computeCrc16(
            reinterpret_cast<const uint8_t*>(&cp),
            sizeof(DumpChunkPacket) - sizeof(uint16_t)
        );

        bool acked = false;
        for (uint8_t attempt = 0; attempt < 10 && !acked && !aborted; ++attempt) {
            radio.standby();
            radio.setFrequency(dumpFreqMhz, true);
            radioIrqFlag = false;
            radio.transmit(reinterpret_cast<uint8_t*>(&cp), sizeof(DumpChunkPacket));

            radioIrqFlag = false;
            radio.startReceive();
            uint32_t waitStart = millis();
            while (millis() - waitStart < 280UL) {
                if (radioIrqFlag) {
                    radioIrqFlag = false;
                    size_t len = radio.getPacketLength();
                    if (len == sizeof(CommandPacket)) {
                        CommandPacket ackCmd{};
                        int16_t st = radio.readData(reinterpret_cast<uint8_t*>(&ackCmd), sizeof(CommandPacket));
                        if (st == RADIOLIB_ERR_NONE &&
                            ackCmd.sync0 == TELEM_SYNC_0 &&
                            ackCmd.sync1 == CMD_SYNC_1 &&
                            ackCmd.cmd_type == LORA_CMD_DUMP_ACK) {
                            uint16_t expCrc = computeCrc16(
                                reinterpret_cast<const uint8_t*>(&ackCmd),
                                sizeof(CommandPacket) - sizeof(uint16_t)
                            );
                            if (ackCmd.crc16 == expCrc) {
                                if (ackCmd.arg32 == 0xFFFFFFFFUL) {
                                    aborted = true;
                                } else if (ackCmd.arg32 >= static_cast<uint32_t>(chunkIdx + 1)) {
                                    acked = true;
                                }
                                break;
                            }
                        }
                    } else if (len > 0) {
                        uint8_t discard[256];
                        radio.readData(discard, (len < sizeof(discard)) ? len : sizeof(discard));
                    }
                    radio.startReceive();
                }
                delay(1);
            }
        }
        if (!acked) {
            aborted = true;
        }
    }

    // Restore radio mode after dump
    radio.standby();
    if (wasRecovery) {
        radio.setBandwidth(RECOVERY_LORA_BW_KHZ);
        radio.setSpreadingFactor(RECOVERY_LORA_SF);
        radio.setCodingRate(RECOVERY_LORA_CR);
        radio.setOutputPower(RECOVERY_LORA_POWER_DBM);
        radio.setFrequency(AFH_CHANNELS_MHZ[recoveryChId], true);
        radio.sleep();
    } else {
        radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
        nextSampleUs = micros();
    }
    radioPhase = RADIO_IDLE;
    radioIrqFlag = false;
}

float afhBandMedianNoiseDbm() {
    float s[AFH_NUM_CHANNELS];
    for (uint8_t i = 0; i < AFH_NUM_CHANNELS; ++i) {
        s[i] = afhNoiseFloorDbm[i];
    }
    for (uint8_t i = 1; i < AFH_NUM_CHANNELS; ++i) {
        float key = s[i];
        int8_t j = static_cast<int8_t>(i) - 1;
        while (j >= 0 && s[j] > key) {
            s[j + 1] = s[j];
            j--;
        }
        s[j + 1] = key;
    }
    return 0.5f * (s[AFH_NUM_CHANNELS / 2 - 1] + s[AFH_NUM_CHANNELS / 2]);
}

float afhAdaptiveBlacklistThresholdDbm() {
    float thr = afhBandMedianNoiseDbm() + AFH_ADAPTIVE_MARGIN_DB;
    if (thr < AFH_NOISE_BLACKLIST_MIN_DBM) thr = AFH_NOISE_BLACKLIST_MIN_DBM;
    if (thr > AFH_NOISE_BLACKLIST_MAX_DBM) thr = AFH_NOISE_BLACKLIST_MAX_DBM;
    return thr;
}

uint16_t afhComputeEffectiveMask() {
    uint16_t m = static_cast<uint16_t>(afhTxCleanMask & afhGsCleanMask);
    while (afhCountActive(m) < AFH_MIN_ACTIVE_CHANNELS) {
        uint8_t quietestCh = 0;
        float quietestRssi = 100.0f;
        for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
            if ((m & (1u << c)) == 0 && afhNoiseFloorDbm[c] < quietestRssi) {
                quietestRssi = afhNoiseFloorDbm[c];
                quietestCh = c;
            }
        }
        m |= static_cast<uint16_t>(1u << quietestCh);
    }
    return m;
}

void afhScheduleMaskUpdate() {
    uint16_t desired = afhComputeEffectiveMask();
    if (desired != afhChannelMask && desired != afhPendingMask) {
        afhPendingMask = desired;
        afhMaskCommitDelay = 2; // Staged 2-hop commit for drop-tolerant receiver sync
    }
}

void handleLoraCommand(const CommandPacket& cmd, float curFreqMhz, bool useRecoveryPhy) {
    // Deduplicate retransmitted commands (except DUMP_ACK which is handled in runLoraFlashDump)
    bool isDup = cmdIdInitialized && (cmd.cmd_id == lastHandledCmdId);
    if (isDup && cmd.cmd_type != LORA_CMD_GET_INFO) {
        sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_OK, curFreqMhz, useRecoveryPhy);
        return;
    }
    cmdIdInitialized = true;
    lastHandledCmdId = cmd.cmd_id;

    switch (cmd.cmd_type) {
        case LORA_CMD_GET_INFO:
            sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_OK, curFreqMhz, useRecoveryPhy);
            break;

        case LORA_CMD_SET_REC_CH:
            if (cmd.arg0 >= AFH_NUM_CHANNELS) {
                sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_BAD_ARG, curFreqMhz, useRecoveryPhy);
                return;
            }
            preferredRecoveryCh = cmd.arg0;
            preferredRecUserSet = true;
            if (inRecovery) {
                recoveryChId = cmd.arg0;
            }
            sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_OK, curFreqMhz, useRecoveryPhy);
            break;

        case LORA_CMD_SET_GS_MASK: {
            uint16_t newGsMask = static_cast<uint16_t>(cmd.arg32 & 0xFFFFu);
            if (afhCountActive(newGsMask) < AFH_MIN_ACTIVE_CHANNELS) {
                sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_BAD_ARG, curFreqMhz, useRecoveryPhy);
                return;
            }
            afhGsCleanMask = newGsMask;
            if (inStandby) {
                afhChannelMask = afhComputeEffectiveMask();
                afhPendingMask = afhChannelMask;
                afhMaskCommitDelay = 0;
                afhMaskEpoch = static_cast<uint8_t>((afhMaskEpoch + 1) & 0x0F);
            } else {
                afhScheduleMaskUpdate();
            }
            sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_OK, curFreqMhz, useRecoveryPhy);
            break;
        }

        case LORA_CMD_ERASE_FLASH:
            if (flightDetected && !inRecovery) {
                sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_IN_FLIGHT, curFreqMhz, useRecoveryPhy);
                return;
            }
            if (cmd.arg0 != LORA_CMD_ERASE_MAGIC) {
                sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_BAD_ARG, curFreqMhz, useRecoveryPhy);
                return;
            }
            if (!flashReady) {
                sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_NO_FLASH, curFreqMhz, useRecoveryPhy);
                return;
            }
            // Reply immediately so ground knows erase started, then erase flash
            sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_BUSY_ERASING, curFreqMhz, useRecoveryPhy);
            performSmartFlashErase();
            nextSampleUs = micros();
            break;

        case LORA_CMD_FORCE_REC:
            sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_OK, curFreqMhz, useRecoveryPhy);
            if (cmd.arg0 == 1) {
                enterRecoveryMode();
            } else {
                exitRecoveryMode();
            }
            break;

        case LORA_CMD_DUMP_START:
            if (flightDetected && !inRecovery) {
                sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_IN_FLIGHT, curFreqMhz, useRecoveryPhy);
                return;
            }
            if (!flashReady) {
                sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_NO_FLASH, curFreqMhz, useRecoveryPhy);
                return;
            }
            flushFlashPageBuffer();
            sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_OK, curFreqMhz, useRecoveryPhy);
            delay(15);
            runLoraFlashDump(static_cast<uint16_t>(cmd.arg32), curFreqMhz, useRecoveryPhy);
            break;

        default:
            sendAckPacket(cmd.cmd_id, cmd.cmd_type, ACK_ERR_BAD_ARG, curFreqMhz, useRecoveryPhy);
            break;
    }
}

void listenForCommandBlocking(uint32_t windowMs, float freqMhz, bool useRecoveryPhy) {
    radio.standby();
    radio.setFrequency(freqMhz, true);
    radioIrqFlag = false;
    radio.startReceive();

    uint32_t startMs = millis();
    while (millis() - startMs < windowMs) {
        processSerialCommands();
        if (radioIrqFlag) {
            radioIrqFlag = false;
            size_t len = radio.getPacketLength();
            if (len == sizeof(CommandPacket)) {
                CommandPacket cmd{};
                int16_t st = radio.readData(reinterpret_cast<uint8_t*>(&cmd), sizeof(CommandPacket));
                if (st == RADIOLIB_ERR_NONE &&
                    cmd.sync0 == TELEM_SYNC_0 &&
                    cmd.sync1 == CMD_SYNC_1) {
                    uint16_t expCrc = computeCrc16(
                        reinterpret_cast<const uint8_t*>(&cmd),
                        sizeof(CommandPacket) - sizeof(uint16_t)
                    );
                    if (cmd.crc16 == expCrc) {
                        handleLoraCommand(cmd, freqMhz, useRecoveryPhy);
                        return;
                    }
                }
            } else if (len > 0) {
                uint8_t discard[256];
                radio.readData(discard, (len < sizeof(discard)) ? len : sizeof(discard));
            }
            radio.startReceive();
        }
        delay(1);
    }
    radio.standby();
}

void afhUpdateChannelQuality(uint8_t ch, float medianRssi) {
    if (ch >= AFH_NUM_CHANNELS) {
        return;
    }

    afhNoiseFloorDbm[ch] = 0.7f * afhNoiseFloorDbm[ch] + 0.3f * medianRssi;
    float blacklistDbm = afhAdaptiveBlacklistThresholdDbm();
    float recoverDbm   = blacklistDbm - AFH_NOISE_HYSTERESIS_DB;

    uint16_t bit = static_cast<uint16_t>(1u << ch);
    bool active = (afhTxCleanMask & bit) != 0;

    if (active) {
        afhGoodStreak[ch] = 0;
        if (medianRssi >= blacklistDbm) {
            if (afhBadStreak[ch] < 255) {
                afhBadStreak[ch]++;
            }
            if (afhBadStreak[ch] >= AFH_BAD_STREAK_LIMIT &&
                afhCountActive(afhTxCleanMask) > AFH_MIN_ACTIVE_CHANNELS) {
                afhTxCleanMask &= static_cast<uint16_t>(~bit);
                afhBadStreak[ch] = 0;
                afhScheduleMaskUpdate();
            }
        } else {
            afhBadStreak[ch] = 0;
        }
    } else {
        afhBadStreak[ch] = 0;
        if (medianRssi <= recoverDbm) {
            if (afhGoodStreak[ch] < 255) {
                afhGoodStreak[ch]++;
            }
            if (afhGoodStreak[ch] >= AFH_GOOD_STREAK_LIMIT) {
                afhTxCleanMask |= bit;
                afhGoodStreak[ch] = 0;
                afhScheduleMaskUpdate();
            }
        } else {
            afhGoodStreak[ch] = 0;
        }
    }
}

void afhInitialScan() {
    if (!radioReady) {
        return;
    }

    afhTxCleanMask = AFH_ALL_CHANNELS_MASK;
    for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
        afhBadStreak[c] = 0;
        afhGoodStreak[c] = 0;

        radio.standby();
        radio.setFrequency(AFH_CHANNELS_MHZ[c], true);
        // Silent RX with zero IRQ mask so DIO1 never fires onRadioTxDone()
        radio.startReceive(RADIOLIB_SX126X_RX_TIMEOUT_INF, 0, 0, 0);
        delayMicroseconds(AFH_RSSI_SETTLE_US);

        float samples[AFH_RSSI_SAMPLE_COUNT] = {};
        for (uint8_t s = 0; s < AFH_RSSI_SAMPLE_COUNT; ++s) {
            samples[s] = radio.getRSSI(false);
            if (s + 1 < AFH_RSSI_SAMPLE_COUNT) {
                delayMicroseconds(AFH_RSSI_SAMPLE_GAP_US);
            }
        }
        afhNoiseFloorDbm[c] = afhMedian5(samples);
    }

    // Apply adaptive median threshold after scanning all 16 channels
    float blacklistDbm = afhAdaptiveBlacklistThresholdDbm();
    for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
        if (afhNoiseFloorDbm[c] >= blacklistDbm) {
            afhTxCleanMask &= static_cast<uint16_t>(~(1u << c));
        }
    }

    // Guarantee at least AFH_MIN_ACTIVE_CHANNELS quietest channels stay enabled
    while (afhCountActive(afhTxCleanMask) < AFH_MIN_ACTIVE_CHANNELS) {
        uint8_t quietestCh = 0;
        float quietestRssi = 100.0f;
        for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
            if ((afhTxCleanMask & (1u << c)) == 0 && afhNoiseFloorDbm[c] < quietestRssi) {
                quietestRssi = afhNoiseFloorDbm[c];
                quietestCh = c;
            }
        }
        afhTxCleanMask |= static_cast<uint16_t>(1u << quietestCh);
    }

    afhChannelMask = afhComputeEffectiveMask();
    afhPendingMask = afhChannelMask;
    afhMaskCommitDelay = 0;

    afhCurHopIdx = afhFirstActiveHop(afhChannelMask);
    afhNextHopIdx = afhNextActiveHop(afhCurHopIdx, afhChannelMask);
    afhAfterNextHopIdx = afhNextActiveHop(afhNextHopIdx, afhChannelMask);

    radio.standby();
    radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
    radioPhase = RADIO_IDLE;
    radioIrqFlag = false;
}

bool afhFindNextBlacklistedHop(uint8_t& outHopIdx) {
    if (afhChannelMask == AFH_ALL_CHANNELS_MASK) {
        return false;
    }
    for (uint8_t step = 0; step < AFH_NUM_CHANNELS; ++step) {
        uint8_t candidate = static_cast<uint8_t>((afhReprobeCursor + step) & 0x0F);
        if (!afhIsHopActive(candidate, afhChannelMask)) {
            afhReprobeCursor = static_cast<uint8_t>((candidate + 1) & 0x0F);
            outHopIdx = candidate;
            return true;
        }
    }
    return false;
}

void afhBeginSilentSense(uint8_t hopIdx, RadioPhase phase) {
    senseHopIdx = static_cast<uint8_t>(hopIdx & 0x0F);
    senseSamples = 0;
    radio.standby();
    radio.setFrequency(afhHopFreqMhz(senseHopIdx), true);
    // Silent RX with zero IRQ mask so DIO1 never fires onRadioTxDone()
    radio.startReceive(RADIOLIB_SX126X_RX_TIMEOUT_INF, 0, 0, 0);
    senseTimerUs = micros() + AFH_RSSI_SETTLE_US;
    radioPhase = phase;
}

void afhAbortSenseToCurrentHop() {
    if (radioPhase == RADIO_SENSE_NEXT || radioPhase == RADIO_SENSE_REPROBE) {
        radio.standby();
        radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
        radioPhase = RADIO_IDLE;
    }
}

void serviceAfhRadio() {
    if (!radioReady || radioPhase == RADIO_IDLE) {
        return;
    }

    if (radioPhase == RADIO_TX_ACTIVE) {
        if (radioIrqFlag || (millis() - txStartMs >= 55UL)) {
            radio.finishTransmit();
            radioIrqFlag = false;
            if (cmdWindowPending) {
                cmdWindowPending = false;
                uint32_t deadline = txStartMs + AFH_CMD_WINDOW_DEADLINE_MS;
                if (static_cast<int32_t>(millis() - deadline) < 0) {
                    radio.startReceive();
                    cmdListenEndMs = deadline;
                    radioPhase = RADIO_CMD_LISTEN;
                    return;
                }
            }
            afhCurHopIdx = afhNextHopIdx;
            afhBeginSilentSense(afhCurHopIdx, RADIO_SENSE_NEXT);
        }
        return;
    }

    if (radioPhase == RADIO_CMD_LISTEN) {
        if (radioIrqFlag) {
            radioIrqFlag = false;
            size_t len = radio.getPacketLength();
            if (len == sizeof(CommandPacket)) {
                CommandPacket cmd{};
                int16_t st = radio.readData(reinterpret_cast<uint8_t*>(&cmd), sizeof(CommandPacket));
                if (st == RADIOLIB_ERR_NONE &&
                    cmd.sync0 == TELEM_SYNC_0 &&
                    cmd.sync1 == CMD_SYNC_1) {
                    uint16_t expCrc = computeCrc16(
                        reinterpret_cast<const uint8_t*>(&cmd),
                        sizeof(CommandPacket) - sizeof(uint16_t)
                    );
                    if (cmd.crc16 == expCrc) {
                        handleLoraCommand(cmd, afhHopFreqMhz(afhCurHopIdx), false);
                        afhCurHopIdx = afhNextHopIdx;
                        radio.standby();
                        radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
                        radioPhase = RADIO_IDLE;
                        return;
                    }
                }
            } else if (len > 0) {
                uint8_t discard[256];
                radio.readData(discard, (len < sizeof(discard)) ? len : sizeof(discard));
            }
            radio.startReceive();
        }
        if (static_cast<int32_t>(millis() - cmdListenEndMs) >= 0) {
            afhCurHopIdx = afhNextHopIdx;
            radio.standby();
            radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
            radioPhase = RADIO_IDLE;
        }
        return;
    }

    // RADIO_SENSE_NEXT or RADIO_SENSE_REPROBE
    if (static_cast<int32_t>(micros() - senseTimerUs) < 0) {
        return;
    }

    senseBuf[senseSamples++] = radio.getRSSI(false);

    if (senseSamples < AFH_RSSI_SAMPLE_COUNT) {
        senseTimerUs = micros() + AFH_RSSI_SAMPLE_GAP_US;
        return;
    }

    afhUpdateChannelQuality(afhHopToChannel(senseHopIdx), afhMedian5(senseBuf));

    if (radioPhase == RADIO_SENSE_NEXT) {
        // Keep the already-promised afhCurHopIdx so ground_rx stays locked and
        // receives the staged channel_mask + 2-hop lookahead in the next packet.
        uint8_t reprobeHop = 0;
        bool hasTimeToReprobe = (loraDivCounter < (LORA_TX_DIVIDER - 1)) &&
                                (static_cast<int32_t>(nextSampleUs - micros()) > 5000);
        if (afhTxCleanMask != AFH_ALL_CHANNELS_MASK &&
            (afhHopCount % AFH_REPROBE_INTERVAL_HOPS) == 0 &&
            hasTimeToReprobe &&
            afhFindNextBlacklistedHop(reprobeHop)) {
            afhBeginSilentSense(reprobeHop, RADIO_SENSE_REPROBE);
            return;
        }

        radio.standby();
        radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
        radioPhase = RADIO_IDLE;
    } else {
        // RADIO_SENSE_REPROBE done: retune back to active hop
        radio.standby();
        radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
        radioPhase = RADIO_IDLE;
    }
}

// ============================================================================
// Battery Voltage Measurement (XIAO nRF52840 Sense internal VBAT divider)
// ============================================================================
void initVbat() {
#ifdef VBAT_ENABLE
    pinMode(VBAT_ENABLE, OUTPUT);
    digitalWrite(VBAT_ENABLE, LOW); // Enable resistor divider
#endif
#ifdef PIN_VBAT
    pinMode(PIN_VBAT, INPUT);
#endif
    analogReadResolution(12);
}

float readVbat() {
#ifdef PIN_VBAT
    uint32_t raw = analogRead(PIN_VBAT);
    // 3.6V ADC reference (12-bit), 1M / 510k divider -> (1000 + 510) / 510 = 2.96078
    return (static_cast<float>(raw) * 3.6f / 4095.0f) * (1510.0f / 510.0f);
#else
    return 0.0f;
#endif
}

// ============================================================================
// QSPI Flash Log Management
// ============================================================================
bool isPageErased(uint32_t addr) {
    uint32_t firstWord = 0;
    if (flash.readBuffer(addr, reinterpret_cast<uint8_t*>(&firstWord), sizeof(firstWord)) != sizeof(firstWord)) {
        return true;
    }
    return firstWord == 0xFFFFFFFFUL;
}

void scanFlashLogEnd() {
    if (!flashReady || flashTotalBytes <= LOG_START_ADDR) {
        flashWriteAddr = LOG_START_ADDR;
        flashRecordCount = 0;
        return;
    }

    uint32_t totalPages = (flashTotalBytes - LOG_START_ADDR) / FLASH_PAGE_SIZE;
    uint32_t lo = 0;
    uint32_t hi = totalPages;

    // Binary search for first erased page
    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2;
        uint32_t addr = LOG_START_ADDR + mid * FLASH_PAGE_SIZE;
        if (isPageErased(addr)) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }

    flashWriteAddr = LOG_START_ADDR + lo * FLASH_PAGE_SIZE;

    // Count valid records in the last written page (if any) or full pages
    flashRecordCount = lo * RECORDS_PER_PAGE;
    if (lo > 0) {
        FlashRecord lastPage[RECORDS_PER_PAGE];
        uint32_t prevAddr = flashWriteAddr - FLASH_PAGE_SIZE;
        flash.readBuffer(prevAddr, reinterpret_cast<uint8_t*>(lastPage), FLASH_PAGE_SIZE);
        uint32_t emptySlots = 0;
        for (uint8_t i = 0; i < RECORDS_PER_PAGE; ++i) {
            if (lastPage[i].timestamp_ms == 0xFFFFFFFFUL) {
                emptySlots++;
            }
        }
        flashRecordCount -= emptySlots;
    }
}

void flushFlashPageBuffer() {
    if (!flashReady || pageBufIdx == 0) {
        return;
    }
    if (flashWriteAddr + FLASH_PAGE_SIZE > flashTotalBytes) {
        // Flash full; preserve existing flight data without wrapping
        pageBufIdx = 0;
        return;
    }

    // Fill unused slots in partial page with 0xFF so they remain erased/sentinel
    if (pageBufIdx < RECORDS_PER_PAGE) {
        memset(&pageBuffer[pageBufIdx], 0xFF, (RECORDS_PER_PAGE - pageBufIdx) * sizeof(FlashRecord));
    }

    flash.writeBuffer(flashWriteAddr, reinterpret_cast<const uint8_t*>(pageBuffer), FLASH_PAGE_SIZE);
    flashWriteAddr += FLASH_PAGE_SIZE;
    flashRecordCount += pageBufIdx;
    pageBufIdx = 0;
}

void appendFlashRecord(const FlashRecord& rec) {
    if (!flashReady) {
        return;
    }
    if (flashWriteAddr + FLASH_PAGE_SIZE > flashTotalBytes) {
        return;
    }
    pageBuffer[pageBufIdx++] = rec;
    if (pageBufIdx >= RECORDS_PER_PAGE) {
        flushFlashPageBuffer();
    }
}

// ============================================================================
// USB Serial Command Interface (921600 baud)
// ============================================================================
void enterStandby() {
    if (inStandby || inRecovery) return;
    flushFlashPageBuffer();
    if (radioReady) {
        radio.standby();
        radio.sleep();
        radioPhase = RADIO_IDLE;
        radioIrqFlag = false;
        cmdWindowPending = false;
    }
    inStandby = true;
    lastBeaconMs = millis();
#ifdef LED_GREEN
    analogWrite(LED_GREEN, 255);
#endif
}

uint8_t selectRecoveryChannel() {
    if (!radioReady) {
        return preferredRecoveryCh;
    }

    // Build deduplicated candidate list: { preferredRecoveryCh, 915.0 (8), 906.0 (2), 924.0 (14) }
    uint8_t candidates[4] = {};
    uint8_t numCandidates = 0;
    uint8_t defaults[4] = { preferredRecoveryCh, 8, 2, 14 };
    for (uint8_t d = 0; d < 4; ++d) {
        uint8_t c = defaults[d];
        if (c >= AFH_NUM_CHANNELS) continue;
        bool exists = false;
        for (uint8_t k = 0; k < numCandidates; ++k) {
            if (candidates[k] == c) {
                exists = true;
                break;
            }
        }
        if (!exists && numCandidates < 4) {
            candidates[numCandidates++] = c;
        }
    }

    uint8_t bestCh = candidates[0];
    float bestRssi = 100.0f;
    float curChRssi = 100.0f;
    float prefChRssi = 100.0f;

    for (uint8_t i = 0; i < numCandidates; ++i) {
        uint8_t ch = candidates[i];
        radio.standby();
        radio.setFrequency(AFH_CHANNELS_MHZ[ch], true);
        radio.startReceive(RADIOLIB_SX126X_RX_TIMEOUT_INF, 0, 0, 0);
        delayMicroseconds(AFH_RSSI_SETTLE_US);
        float peak = -140.0f;
        for (uint8_t s = 0; s < AFH_RSSI_SAMPLE_COUNT; ++s) {
            float rssi = radio.getRSSI(false);
            if (rssi > peak) peak = rssi;
            if (s + 1 < AFH_RSSI_SAMPLE_COUNT) delayMicroseconds(AFH_RSSI_SAMPLE_GAP_US);
        }
        afhNoiseFloorDbm[ch] = 0.5f * afhNoiseFloorDbm[ch] + 0.5f * peak;
        if (ch == recoveryChId) {
            curChRssi = peak;
        }
        if (ch == preferredRecoveryCh) {
            prefChRssi = peak;
        }
        if (peak < bestRssi) {
            bestRssi = peak;
            bestCh = ch;
        }
    }

    // If user/ground explicitly chose a recovery channel and it is clean, honor it
    if (preferredRecUserSet && prefChRssi < AFH_NOISE_BLACKLIST_DBM) {
        return preferredRecoveryCh;
    }

    // Otherwise always choose the quietest channel, with 5 dB hysteresis if already clean
    if (curChRssi < AFH_NOISE_BLACKLIST_DBM && curChRssi <= bestRssi + 5.0f) {
        return recoveryChId;
    }
    return bestCh;
}

void enterRecoveryMode() {
    if (inRecovery) return;

    // 1. Flush any buffered 100 Hz IMU samples and stop QSPI logging permanently
    flushFlashPageBuffer();

    // 2. Power down LSM6DS3 accelerometer & gyroscope (~3 uA) to save battery
    if (imuReady) {
        imu.writeRegister(LSM6DS3_ACC_GYRO_CTRL1_XL, 0x00);
        imu.writeRegister(LSM6DS3_ACC_GYRO_CTRL2_G, 0x00);
    }

    // (Future GPS hook: once GPS is wired, freeze lastGpsFix and power down GPS here)

    // 3. Reconfigure SX1262 to Long-Range Recovery PHY (SF10 / 125 kHz / 22 dBm)
    if (radioReady) {
        radio.standby();
        radio.setBandwidth(RECOVERY_LORA_BW_KHZ);
        radio.setSpreadingFactor(RECOVERY_LORA_SF);
        radio.setCodingRate(RECOVERY_LORA_CR);
        radio.setOutputPower(RECOVERY_LORA_POWER_DBM);
        recoveryChId = selectRecoveryChannel();
        radio.setFrequency(AFH_CHANNELS_MHZ[recoveryChId], true);
        radio.sleep();
        radioPhase = RADIO_IDLE;
        radioIrqFlag = false;
        cmdWindowPending = false;
    }

    inStandby = false;
    inRecovery = true;
    recoveryEnteredMs = millis();
    recoveryBeaconCnt = 0;
    lastBeaconMs = 0; // Fire first recovery beacon immediately

#ifdef LED_GREEN
    analogWrite(LED_GREEN, 255);
#endif
}

void exitRecoveryMode() {
    if (!inRecovery) return;

    inRecovery = false;
    flightDetected = false;
    launchStreak = 0;
    lastMotionMs = millis();
    stillSinceMs = lastMotionMs;

    // Wake LSM6DS3 IMU back into 100 Hz active operation
    if (imu.begin() == 0) {
        imuReady = true;
    }

    // Restore Flight AFH PHY (SF7 / 250 kHz / 22 dBm)
    if (radioReady) {
        radio.standby();
        radio.setBandwidth(LORA_BW_KHZ);
        radio.setSpreadingFactor(LORA_SF);
        radio.setCodingRate(LORA_CR);
        radio.setOutputPower(LORA_POWER_DBM);
        afhInitialScan();
    }

    nextSampleUs = micros();
}

void exitStandby() {
    if (inRecovery) {
        exitRecoveryMode();
        return;
    }
    if (!inStandby) return;
    inStandby = false;
    lastMotionMs = millis();
    stillSinceMs = lastMotionMs;
    if (radioReady) {
        radio.standby();
        radio.setOutputPower(LORA_POWER_DBM);
        afhCurHopIdx = afhFirstActiveHop(afhChannelMask);
        afhNextHopIdx = afhNextActiveHop(afhCurHopIdx, afhChannelMask);
        radio.setFrequency(afhHopFreqMhz(afhCurHopIdx), true);
        radioPhase = RADIO_IDLE;
        radioIrqFlag = false;
        cmdWindowPending = false;
    }
    nextSampleUs = micros();
}

void handleAfhCommand() {
    uint8_t ch = inRecovery ? recoveryChId : afhHopToChannel(afhCurHopIdx);
    float freq = AFH_CHANNELS_MHZ[ch];
    Serial.print("AFH ch=");
    Serial.print(ch);
    Serial.print(" freq=");
    Serial.print(freq, 1);
    Serial.print(" mask=0x");
    Serial.print(afhChannelMask, HEX);
    Serial.print(" active=");
    Serial.print(afhCountActive(afhChannelMask));
    Serial.print(" hops=");
    Serial.print(afhHopCount);
    Serial.print(" noise=");
    for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
        if (c > 0) Serial.print(',');
        Serial.print(afhNoiseFloorDbm[c], 1);
    }
    Serial.println();
}

void handleInfoCommand() {
    uint32_t usedBytes = (flashWriteAddr > LOG_START_ADDR) ? (flashWriteAddr - LOG_START_ADDR) : 0;
    usedBytes += pageBufIdx * sizeof(FlashRecord);
    uint32_t totalLogBytes = (flashTotalBytes > LOG_START_ADDR) ? (flashTotalBytes - LOG_START_ADDR) : 0;
    uint32_t totalRecs = flashRecordCount + pageBufIdx;

    Serial.print("INFO used=");
    Serial.print(usedBytes);
    Serial.print(" total=");
    Serial.print(totalLogBytes);
    Serial.print(" records=");
    Serial.print(totalRecs);
    Serial.print(" mode=");
    if (inRecovery) {
        Serial.println("RECOVERY");
    } else if (inStandby) {
        Serial.println("STANDBY");
    } else {
        Serial.println("ACTIVE");
    }
}

void handleDumpCommand() {
    flushFlashPageBuffer();

    Serial.println("timestamp_ms,ax,ay,az,gx,gy,gz,vbat");

    if (flashReady && flashWriteAddr > LOG_START_ADDR) {
        FlashRecord page[RECORDS_PER_PAGE];
        for (uint32_t addr = LOG_START_ADDR; addr < flashWriteAddr; addr += FLASH_PAGE_SIZE) {
            flash.readBuffer(addr, reinterpret_cast<uint8_t*>(page), FLASH_PAGE_SIZE);
            for (uint8_t i = 0; i < RECORDS_PER_PAGE; ++i) {
                if (page[i].timestamp_ms == 0xFFFFFFFFUL) {
                    continue;
                }
                Serial.print(page[i].timestamp_ms);
                Serial.print(',');
                Serial.print(page[i].ax, 4);
                Serial.print(',');
                Serial.print(page[i].ay, 4);
                Serial.print(',');
                Serial.print(page[i].az, 4);
                Serial.print(',');
                Serial.print(page[i].gx, 3);
                Serial.print(',');
                Serial.print(page[i].gy, 3);
                Serial.print(',');
                Serial.print(page[i].gz, 3);
                Serial.print(',');
                Serial.println(page[i].vbat, 3);
            }
        }
    }

    Serial.println("EOF_DUMP");
}

void handleEraseCommand() {
    pageBufIdx = 0;
    if (flashReady) {
        flash.eraseChip();
        flash.waitUntilReady();
        flashWriteAddr = LOG_START_ADDR;
        flashRecordCount = 0;
    }
    Serial.println("ERASE_OK");
}

void processSerialCommands() {
    while (Serial.available() > 0) {
        char c = static_cast<char>(Serial.read());
        if (c == '\r') {
            continue;
        }
        if (c == '\n') {
            serialCmdBuf.trim();
            if (serialCmdBuf == "PING") {
                Serial.print("PONG_FLIGHT_TX ");
                Serial.println(DEVICE_NAME);
            } else if (serialCmdBuf == "NAME") {
                Serial.print("NAME ");
                Serial.println(DEVICE_NAME);
            } else if (serialCmdBuf == "INFO") {
                handleInfoCommand();
            } else if (serialCmdBuf == "DUMP") {
                handleDumpCommand();
            } else if (serialCmdBuf == "ERASE") {
                handleEraseCommand();
            } else if (serialCmdBuf == "STANDBY") {
                enterStandby();
                Serial.println("STANDBY_ON");
            } else if (serialCmdBuf == "RECOVERY") {
                enterRecoveryMode();
                Serial.println("RECOVERY_ON");
            } else if (serialCmdBuf == "WAKE") {
                exitStandby();
                Serial.println("STANDBY_OFF");
            } else if (serialCmdBuf == "AUTO_OFF") {
                autoStandbyEnabled = false;
                exitStandby();
                Serial.println("AUTO_STANDBY_OFF");
            } else if (serialCmdBuf == "AUTO_ON") {
                autoStandbyEnabled = true;
                lastMotionMs = millis();
                Serial.println("AUTO_STANDBY_ON");
            } else if (serialCmdBuf == "AFH") {
                handleAfhCommand();
            }
            serialCmdBuf = "";
        } else if (serialCmdBuf.length() < 64) {
            serialCmdBuf += c;
        }
    }
}

// ============================================================================
// Setup & Main Loop
// ============================================================================
void setup() {
    Serial.begin(921600);
    delay(200);

#ifdef LED_GREEN
    pinMode(LED_GREEN, OUTPUT);
    analogWrite(LED_GREEN, 255); // Active-LOW: 255 = OFF
#endif

    initVbat();

    // 1. Initialize onboard 2MB QSPI Flash (dedicated QSPI peripheral)
    if (flash.begin(&P25Q16H_DEV, 1) || flash.begin()) {
        flashReady = true;
        flashTotalBytes = flash.size();
        scanFlashLogEnd();
    }

    // 2. Initialize LSM6DS3 IMU over I2C
    if (imu.begin() == 0) {
        imuReady = true;
    }

    // 3. Initialize Wio-SX1262 over standard SPI (D8-D10)
    SPI.setPins(LORA_MISO, LORA_SCK, LORA_MOSI);
    SPI.begin();

    int16_t state = radio.begin(
        LORA_FREQ_MHZ,
        LORA_BW_KHZ,
        LORA_SF,
        LORA_CR,
        RADIOLIB_SX126X_SYNC_WORD_PRIVATE,
        LORA_POWER_DBM,
        8,
        LORA_TCXO_VOLTS
    );

    if (state == RADIOLIB_ERR_NONE) {
        radio.setCRC(true);
#if USE_EXTERNAL_RF_SWITCH
        radio.setRfSwitchPins(LORA_RF_SW, RADIOLIB_NC);
#else
        radio.setDio2AsRfSwitch(true);
#endif
        radio.setDio1Action(onRadioDio1);
        radioReady = true;
        afhInitialScan();
    }

    nextSampleUs = micros();
    lastMotionMs = millis();
}

void loop() {
    // Always service USB Serial commands promptly
    processSerialCommands();

    if (inRecovery) {
        // Post-Landing Long-Range Recovery Mode:
        // - 100 Hz IMU & QSPI flash logging are OFF (IMU powered down)
        // - All battery goes into full-power 22 dBm SF10/125 kHz LoRa beacons
        uint32_t nowMs = millis();
        float vbat = readVbat();
        bool lowBat = (vbat > 0.5f) && (vbat < RECOVERY_LOWBAT_VOLTS);
        uint32_t beaconIntervalMs = lowBat ? RECOVERY_BEACON_LOWBAT_MS : RECOVERY_BEACON_NORMAL_MS;

        if (radioReady && (lastBeaconMs == 0 || (nowMs - lastBeaconMs >= beaconIntervalMs))) {
            lastBeaconMs = nowMs;

            // Every 10th beacon, re-verify recovery channel cleanliness
            if (recoveryBeaconCnt > 0 && (recoveryBeaconCnt % 10UL) == 0) {
                recoveryChId = selectRecoveryChannel();
            }

            uint16_t fixAgeSec = 0;
            if (lastGpsFix.valid) {
                uint32_t ageSec = (nowMs - lastGpsFix.fixTimestampMs) / 1000UL;
                fixAgeSec = (ageSec > 65535UL) ? 65535u : static_cast<uint16_t>(ageSec);
            }

            RecoveryPacket pkt{};
            pkt.sync0        = TELEM_SYNC_0;
            pkt.sync1        = RECOVERY_SYNC_1;
            pkt.packet_id    = packetCounter++;
            pkt.timestamp_ms = nowMs;
            pkt.lat_e7       = lastGpsFix.lat_e7;
            pkt.lon_e7       = lastGpsFix.lon_e7;
            pkt.alt_mm       = lastGpsFix.alt_mm;
            pkt.gps_sats     = lastGpsFix.sats;
            pkt.flags        = recoveryPackFlags(lastGpsFix.valid, lowBat, true, recoveryChId);
            pkt.fix_age_s    = fixAgeSec;
            pkt.vbat         = vbat;
            pkt.crc16        = computeCrc16(
                reinterpret_cast<const uint8_t*>(&pkt),
                sizeof(RecoveryPacket) - sizeof(uint16_t)
            );

#ifdef LED_GREEN
            analogWrite(LED_GREEN, 220); // Ultra-dim brief pulse only during TX
#endif
            radio.standby();
            radio.setFrequency(AFH_CHANNELS_MHZ[recoveryChId], true);
            radio.setOutputPower(RECOVERY_LORA_POWER_DBM);
            radioIrqFlag = false;
            radioPhase = RADIO_TX_ACTIVE;
            radio.transmit(reinterpret_cast<uint8_t*>(&pkt), sizeof(RecoveryPacket));
            radioIrqFlag = false;
            radioPhase = RADIO_IDLE;
            recoveryBeaconCnt++;

            // Open brief SF10/125k RX window for Ground -> Rocket commands
            listenForCommandBlocking(AFH_CMD_WINDOW_REC_MS, AFH_CHANNELS_MHZ[recoveryChId], true);
            if (inRecovery) {
                radio.sleep();
            }
#ifdef LED_GREEN
            analogWrite(LED_GREEN, 255);
#endif
        }

        delay(250); // Deep FreeRTOS tickless idle sleep between beacons
        return;
    }

    if (inStandby) {
        // Low-power standby: poll IMU at 10 Hz, sleep CPU between samples,
        // send a 10 dBm heartbeat beacon every 5s, and wake instantly on motion/launch.
        uint32_t nowMs = millis();
        float ax = 0.0f, ay = 0.0f, az = 0.0f;
        float gx = 0.0f, gy = 0.0f, gz = 0.0f;
        if (imuReady) {
            ax = imu.readFloatAccelX();
            ay = imu.readFloatAccelY();
            az = imu.readFloatAccelZ();
            gx = imu.readFloatGyroX();
            gy = imu.readFloatGyroY();
            gz = imu.readFloatGyroZ();
            imuSpikeFilter.apply(ax, ay, az, gx, gy, gz);
        }
        float aMag = sqrtf(ax * ax + ay * ay + az * az);
        float gMag = sqrtf(gx * gx + gy * gy + gz * gz);

        if (fabsf(aMag - 1.0f) >= STANDBY_WAKE_ACCEL_G || gMag >= STANDBY_WAKE_GYRO_DPS) {
            exitStandby();
            return;
        }

        // Dim 50 ms green pulse every 5s in standby
#ifdef LED_GREEN
        bool pulseOn = (nowMs % STANDBY_BEACON_MS) < 50;
        analogWrite(LED_GREEN, pulseOn ? 200 : 255);
#endif

        // Send 1 low-power (10 dBm) beacon every 5s on active anchor channel
        if (radioReady && (nowMs - lastBeaconMs >= STANDBY_BEACON_MS)) {
            lastBeaconMs = nowMs;

            // Quick adaptive median noise check on anchor channel before transmitting
            uint8_t anchorHop = afhFirstActiveHop(afhChannelMask);
            radio.standby();
            radio.setFrequency(afhHopFreqMhz(anchorHop), true);
            radio.startReceive(RADIOLIB_SX126X_RX_TIMEOUT_INF, 0, 0, 0);
            delayMicroseconds(AFH_RSSI_SETTLE_US);
            float samples[AFH_RSSI_SAMPLE_COUNT] = {};
            for (uint8_t s = 0; s < AFH_RSSI_SAMPLE_COUNT; ++s) {
                samples[s] = radio.getRSSI(false);
                if (s + 1 < AFH_RSSI_SAMPLE_COUNT) delayMicroseconds(AFH_RSSI_SAMPLE_GAP_US);
            }
            afhUpdateChannelQuality(afhHopToChannel(anchorHop), afhMedian5(samples));
            if (afhMaskCommitDelay > 0) {
                afhChannelMask = afhPendingMask;
                afhMaskCommitDelay = 0;
                afhMaskEpoch = static_cast<uint8_t>((afhMaskEpoch + 1) & 0x0F);
            }

            // Re-pick anchor if it was just blacklisted
            anchorHop = afhFirstActiveHop(afhChannelMask);
            afhCurHopIdx = anchorHop;
            afhNextHopIdx = anchorHop; // nextHop == curHop signals Standby beacon
            afhAfterNextHopIdx = anchorHop;
            radio.standby();
            radio.setFrequency(afhHopFreqMhz(anchorHop), true);

            float vbat = readVbat();
            TelemetryPacket pkt{};
            pkt.sync0         = TELEM_SYNC_0;
            pkt.sync1         = TELEM_SYNC_1;
            pkt.packet_id     = packetCounter++;
            pkt.timestamp_ms  = nowMs;
            pkt.ax_mg         = afhPackAccelMg(ax);
            pkt.ay_mg         = afhPackAccelMg(ay);
            pkt.az_mg         = afhPackAccelMg(az);
            pkt.gx_d10        = afhPackGyroD10(gx);
            pkt.gy_d10        = afhPackGyroD10(gy);
            pkt.gz_d10        = afhPackGyroD10(gz);
            pkt.vbat_mv       = afhPackVbatMv(vbat);
            pkt.lat_e7        = lastGpsFix.lat_e7;
            pkt.lon_e7        = lastGpsFix.lon_e7;
            pkt.alt_mm        = lastGpsFix.alt_mm;
            pkt.gps_info      = afhPackGpsInfo(lastGpsFix.valid, lastGpsFix.sats);
            pkt.hop_info      = afhPackHopInfo(anchorHop, anchorHop);
            pkt.hop_lookahead = afhPackLookahead(anchorHop, afhMaskEpoch);
            pkt.channel_mask  = afhChannelMask;
            pkt.tx_flags      = afhPackTxFlags(true, false, (flashRecordCount + pageBufIdx) > 0, preferredRecoveryCh);
            pkt.crc16 = computeCrc16(
                reinterpret_cast<const uint8_t*>(&pkt),
                sizeof(TelemetryPacket) - sizeof(uint16_t)
            );
            radio.setOutputPower(10);
            radioIrqFlag = false;
            radioPhase = RADIO_TX_ACTIVE;
            radio.transmit(reinterpret_cast<uint8_t*>(&pkt), sizeof(TelemetryPacket));
            radioIrqFlag = false;
            radioPhase = RADIO_IDLE;
            afhHopCount++;

            // Open brief SF7/250k RX window for Ground -> Rocket commands
            listenForCommandBlocking(100UL, afhHopFreqMhz(anchorHop), false);
            if (inStandby) {
                radio.sleep();
            }
        }

        delay(100); // FreeRTOS tickless idle sleep on nRF52840
        return;
    }

    // Advance non-blocking AFH TX / quiet-channel sensing state machine
    serviceAfhRadio();

#ifdef LED_GREEN
    // Half-power green blink once every 3 seconds (100 ms ON at 50% PWM) when all systems are healthy
    if (radioReady && imuReady && flashReady) {
        bool pulseOn = (millis() % 3000) < 100;
        analogWrite(LED_GREEN, pulseOn ? 128 : 255);
    } else {
        analogWrite(LED_GREEN, 255);
    }
#endif

    // Non-blocking 100 Hz (10 ms) IMU acquisition loop
    uint32_t nowUs = micros();
    if (static_cast<int32_t>(nowUs - nextSampleUs) >= 0) {
        nextSampleUs += IMU_INTERVAL_US;

        // Prevent runaway catch-up after blocking USB DUMP/ERASE
        if (static_cast<int32_t>(nowUs - nextSampleUs) > static_cast<int32_t>(IMU_INTERVAL_US * 5)) {
            nextSampleUs = nowUs + IMU_INTERVAL_US;
        }

        uint32_t tsMs = millis();
        float ax = 0.0f, ay = 0.0f, az = 0.0f;
        float gx = 0.0f, gy = 0.0f, gz = 0.0f;

        if (imuReady) {
            ax = imu.readFloatAccelX();
            ay = imu.readFloatAccelY();
            az = imu.readFloatAccelZ();
            gx = imu.readFloatGyroX();
            gy = imu.readFloatGyroY();
            gz = imu.readFloatGyroZ();
            imuSpikeFilter.apply(ax, ay, az, gx, gy, gz);
        }
        float vbat = readVbat();

        // Track launch, landing (auto-recovery), and pre-launch auto-standby
        float aMag = sqrtf(ax * ax + ay * ay + az * az);
        float gMag = sqrtf(gx * gx + gy * gy + gz * gz);

        if (!flightDetected) {
            if (aMag >= LAUNCH_ACCEL_G) {
                if (launchStreak < 255) launchStreak++;
                if (launchStreak >= LAUNCH_CONFIRM_SAMPLES) {
                    flightDetected = true;
                    stillSinceMs = tsMs;
                }
            } else {
                launchStreak = 0;
            }

            if (fabsf(aMag - 1.0f) >= 0.15f || gMag >= 5.0f) {
                lastMotionMs = tsMs;
            } else if (autoStandbyEnabled && (tsMs - lastMotionMs >= STANDBY_IDLE_TIMEOUT_MS)) {
                enterStandby();
                return;
            }
        } else {
            // Post-launch: detect landing (sustained stillness) -> enter Recovery Mode
            if (fabsf(aMag - 1.0f) < LANDING_STILL_ACCEL_G && gMag < LANDING_STILL_GYRO_DPS) {
                if (tsMs - stillSinceMs >= LANDING_STILL_TIMEOUT_MS) {
                    enterRecoveryMode();
                    return;
                }
            } else {
                stillSinceMs = tsMs;
            }
        }

        // 1. Start non-blocking LoRa AFH TX BEFORE QSPI flash write so page
        //    programming runs concurrently with the ~23.1 ms RF transmission.
        loraDivCounter++;
        if (loraDivCounter >= LORA_TX_DIVIDER) {
            loraDivCounter = 0;

            if (skipNextTxSlot) {
                // This slot belongs to the active pad command RX window
                skipNextTxSlot = false;
            } else if (radioReady) {
                afhAbortSenseToCurrentHop();
                if (radioPhase == RADIO_IDLE) {
                    if (afhMaskCommitDelay > 0) {
                        afhMaskCommitDelay--;
                        if (afhMaskCommitDelay == 0) {
                            afhChannelMask = afhPendingMask;
                            afhMaskEpoch = static_cast<uint8_t>((afhMaskEpoch + 1) & 0x0F);
                        }
                    }
                    afhNextHopIdx = afhNextActiveHop(afhCurHopIdx, afhChannelMask);
                    uint16_t afterMask = (afhMaskCommitDelay == 1) ? afhPendingMask : afhChannelMask;
                    afhAfterNextHopIdx = afhNextActiveHop(afhNextHopIdx, afterMask);

                    bool padIdle = !flightDetected && (tsMs - lastMotionMs >= 2000UL);
                    bool openCmdWin = padIdle && (((afhHopCount + 1) % AFH_CMD_WINDOW_INTERVAL) == 0);
                    cmdWindowPending = openCmdWin;
                    skipNextTxSlot   = openCmdWin;

                    TelemetryPacket pkt{};
                    pkt.sync0         = TELEM_SYNC_0;
                    pkt.sync1         = TELEM_SYNC_1;
                    pkt.packet_id     = packetCounter++;
                    pkt.timestamp_ms  = tsMs;
                    pkt.ax_mg         = afhPackAccelMg(ax);
                    pkt.ay_mg         = afhPackAccelMg(ay);
                    pkt.az_mg         = afhPackAccelMg(az);
                    pkt.gx_d10        = afhPackGyroD10(gx);
                    pkt.gy_d10        = afhPackGyroD10(gy);
                    pkt.gz_d10        = afhPackGyroD10(gz);
                    pkt.vbat_mv       = afhPackVbatMv(vbat);
                    pkt.lat_e7        = lastGpsFix.lat_e7;
                    pkt.lon_e7        = lastGpsFix.lon_e7;
                    pkt.alt_mm        = lastGpsFix.alt_mm;
                    pkt.gps_info      = afhPackGpsInfo(lastGpsFix.valid, lastGpsFix.sats);
                    pkt.hop_info      = afhPackHopInfo(afhCurHopIdx, afhNextHopIdx);
                    pkt.hop_lookahead = afhPackLookahead(afhAfterNextHopIdx, afhMaskEpoch);
                    pkt.channel_mask  = (afhMaskCommitDelay > 0) ? afhPendingMask : afhChannelMask;
                    pkt.tx_flags      = afhPackTxFlags(
                        openCmdWin,
                        flightDetected,
                        (flashRecordCount + pageBufIdx) > 0,
                        preferredRecoveryCh
                    );
                    pkt.crc16         = computeCrc16(
                        reinterpret_cast<const uint8_t*>(&pkt),
                        sizeof(TelemetryPacket) - sizeof(uint16_t)
                    );

                    radioIrqFlag = false;
                    radioPhase = RADIO_TX_ACTIVE;
                    txStartMs = millis();
                    int16_t txState = radio.startTransmit(reinterpret_cast<uint8_t*>(&pkt), sizeof(TelemetryPacket));
                    if (txState == RADIOLIB_ERR_NONE) {
                        afhHopCount++;
                    } else {
                        radioIrqFlag = false;
                        cmdWindowPending = false;
                        skipNextTxSlot = false;
                        radioPhase = RADIO_IDLE;
                    }
                }
            }
        }

        // 2. Log every 100 Hz sample to buffered QSPI flash
        FlashRecord rec{tsMs, ax, ay, az, gx, gy, gz, vbat};
        appendFlashRecord(rec);
    }
}
