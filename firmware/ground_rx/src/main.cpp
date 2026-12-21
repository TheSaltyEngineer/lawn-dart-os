#include <Arduino.h>
#include <SPI.h>
#include <RadioLib.h>
#include <bluefruit.h>
#include "afh_protocol.h"

#ifndef USB_PRODUCT
#define USB_PRODUCT "GS-1"
#endif
constexpr const char* STATION_NAME = USB_PRODUCT;

// ============================================================================
// Hardware Configuration & RF Switch Toggle
// ============================================================================
// Set to 1 to use D5 as the external RF switch control pin (standard Wio-SX1262 XIAO).
// Set to 0 to use SX1262 DIO2 as the RF switch control.
#define USE_EXTERNAL_RF_SWITCH 1

// Wio-SX1262 XIAO Header Pinout
constexpr uint8_t LORA_SCK   = D8;
constexpr uint8_t LORA_MISO  = D9;
constexpr uint8_t LORA_MOSI  = D10;
constexpr uint8_t LORA_NSS   = D4;
constexpr uint8_t LORA_DIO1  = D1;
constexpr uint8_t LORA_NRST  = D2;
constexpr uint8_t LORA_BUSY  = D3;
constexpr uint8_t LORA_RF_SW = D5;

// ============================================================================
// LoRa Radio Parameters (Must match flight_tx)
// ============================================================================
constexpr float   LORA_FREQ_MHZ   = 915.0f;   // Initial anchor & image-cal band
constexpr float   LORA_BW_KHZ     = 500.0f;   // 500.0 kHz DTS active PHY (must match flight_tx)
constexpr uint8_t LORA_SF         = 7;
constexpr uint8_t LORA_CR         = 5;
constexpr int8_t  LORA_POWER_DBM  = 22;
constexpr float   LORA_TCXO_VOLTS = 1.8f;

// ============================================================================
// Peripherals & Globals
// ============================================================================
SX1262 radio = new Module(LORA_NSS, LORA_DIO1, LORA_NRST, LORA_BUSY);
BLEUart bleuart;

volatile bool     rxPacketFlag      = false;
volatile uint32_t rxDoneTimestampUs = 0;
bool radioReady = false;
uint32_t lastValidRxMs = 0;
String serialCmdBuf;
String bleCmdBuf;

// Synchronized passive AFH + Long-Range Recovery + Bidirectional Uplink state
enum RxAfhState : uint8_t {
    RX_SEARCH,
    RX_LOCKED_ACTIVE,
    RX_LOCKED_STANDBY,
    RX_LOCKED_RECOVERY,
    RX_LORA_DUMP
};

enum RxPhyMode : uint8_t {
    PHY_FLIGHT_AFH,
    PHY_RECOVERY_LR
};

RxAfhState rxState              = RX_SEARCH;
RxPhyMode  rxPhyMode            = PHY_FLIGHT_AFH;
bool       recoveryHuntForced   = false;
uint16_t   rxChannelMask        = AFH_ALL_CHANNELS_MASK;
uint8_t    rxHopIdx             = 0;
uint8_t    rxAfterNextHopIdx    = 0;
bool       hasAfterNextHop      = false;
uint8_t    rxRecSlotIdx         = 0;
uint8_t    preferredRecoveryCh  = RECOVERY_DEFAULT_CH; // Actual ch ID 0..15
uint32_t   expectedNextRxDoneUs = 0;
uint8_t    missedHops           = 0;
uint32_t   lastActiveTelemMs    = 0;
uint32_t   searchDwellStartMs   = 0;
uint32_t   searchDwellLimitMs   = AFH_ANCHOR_DWELL_MS;
bool       searchCheckRecoveryNext = false;
bool       headerGraceUsed      = false;
uint32_t   rxTotalHops          = 0;
uint32_t   rxLockLosses         = 0;

uint8_t stationSearchStartHop() {
    // Stagger RX_SEARCH starting hops across stations: GS-1 -> 0, GS-2 -> 8, GS-3 -> 4, GS-4 -> 12
    static const uint8_t kOffsets[4] = { 0, 8, 4, 12 };
    int idx = 0;
    const char* p = STATION_NAME;
    while (*p != '\0') {
        if (*p >= '0' && *p <= '9') {
            idx = 0;
            while (*p >= '0' && *p <= '9') {
                idx = idx * 10 + (*p - '0');
                p++;
            }
            break;
        }
        p++;
    }
    if (idx <= 0) idx = 1;
    return kOffsets[(idx - 1) & 3];
}

// Uplink command queue (sent during flight_tx cmd window)
bool          rxCmdQueued      = false;
CommandPacket queuedCmd{};
uint8_t       queuedCmdRetries = 0;
uint8_t       nextCmdId        = 1;

// LoRa Flash Dump state
uint16_t   dumpExpectedChunk   = 0;
uint16_t   dumpTotalChunks     = 0;
uint32_t   dumpLastRxMs        = 0;
float      dumpFreqMhz         = 915.0f;
bool       dumpAbortRequested  = false;
uint16_t   dumpChunksReceived  = 0;

// ============================================================================
// Radio ISR & AFH / Recovery / Uplink Helpers (CRC-16 in afh_protocol.h)
// ============================================================================
void onRadioDio1() {
    rxDoneTimestampUs = micros();
    rxPacketFlag = true;
}

uint8_t buildRecoveryScanList(uint8_t out[4]) {
    uint8_t defaults[4] = { preferredRecoveryCh, 8, 2, 14 };
    uint8_t count = 0;
    for (uint8_t d = 0; d < 4; ++d) {
        uint8_t c = defaults[d];
        if (c >= AFH_NUM_CHANNELS) continue;
        bool exists = false;
        for (uint8_t k = 0; k < count; ++k) {
            if (out[k] == c) {
                exists = true;
                break;
            }
        }
        if (!exists && count < 4) {
            out[count++] = c;
        }
    }
    return count;
}

uint8_t currentRecoveryChId() {
    uint8_t list[4] = {};
    uint8_t n = buildRecoveryScanList(list);
    return (n > 0) ? list[rxRecSlotIdx % n] : RECOVERY_DEFAULT_CH;
}

void emitLine(const char* line) {
    Serial.println(line);
    if (Bluefruit.connected() && bleuart.notifyEnabled()) {
        bleuart.println(line);
    }
}

void setRxPhyMode(RxPhyMode mode) {
    if (rxPhyMode == mode) {
        return;
    }
    radio.standby();
    if (mode == PHY_RECOVERY_LR) {
        radio.setBandwidth(RECOVERY_LORA_BW_KHZ);
        radio.setSpreadingFactor(RECOVERY_LORA_SF);
        radio.setCodingRate(RECOVERY_LORA_CR);
    } else {
        radio.setBandwidth(LORA_BW_KHZ);
        radio.setSpreadingFactor(LORA_SF);
        radio.setCodingRate(LORA_CR);
    }
    rxPhyMode = mode;
}

void tuneRxToHop(uint8_t hopIdx) {
    rxHopIdx = static_cast<uint8_t>(hopIdx & 0x0F);
    setRxPhyMode(PHY_FLIGHT_AFH);
    radio.standby();
    radio.setFrequency(afhHopFreqMhz(rxHopIdx), true);
    rxPacketFlag = false;
    radio.startReceive();
    headerGraceUsed = false;
    rxTotalHops++;
}

void tuneRxRecoveryChannel(uint8_t slotIdx) {
    uint8_t list[4] = {};
    uint8_t n = buildRecoveryScanList(list);
    rxRecSlotIdx = static_cast<uint8_t>(slotIdx % n);
    uint8_t chId = list[rxRecSlotIdx];
    setRxPhyMode(PHY_RECOVERY_LR);
    radio.standby();
    radio.setFrequency(AFH_CHANNELS_MHZ[chId], true);
    rxPacketFlag = false;
    radio.startReceive();
    headerGraceUsed = false;
    rxTotalHops++;
}

void tuneRxRecoveryDirectCh(uint8_t chId) {
    if (chId >= AFH_NUM_CHANNELS) chId = RECOVERY_DEFAULT_CH;
    uint8_t list[4] = {};
    uint8_t n = buildRecoveryScanList(list);
    rxRecSlotIdx = 0;
    for (uint8_t i = 0; i < n; ++i) {
        if (list[i] == chId) {
            rxRecSlotIdx = i;
            break;
        }
    }
    setRxPhyMode(PHY_RECOVERY_LR);
    radio.standby();
    radio.setFrequency(AFH_CHANNELS_MHZ[chId], true);
    rxPacketFlag = false;
    radio.startReceive();
    headerGraceUsed = false;
    rxTotalHops++;
}

void enterRxSearch(uint8_t startHopIdx, uint32_t dwellMs) {
    rxState = RX_SEARCH;
    missedHops = 0;
    searchDwellStartMs = millis();
    if (recoveryHuntForced) {
        searchDwellLimitMs = RECOVERY_SEARCH_DWELL_MS;
        tuneRxRecoveryChannel(rxRecSlotIdx);
        return;
    }
    searchDwellLimitMs = dwellMs;
    tuneRxToHop(startHopIdx);
}

void queueLoraCommand(uint8_t cmdType, uint8_t arg0, uint32_t arg32) {
    queuedCmd = CommandPacket{};
    queuedCmd.sync0    = TELEM_SYNC_0;
    queuedCmd.sync1    = CMD_SYNC_1;
    queuedCmd.cmd_id   = nextCmdId++;
    if (nextCmdId == 0) nextCmdId = 1;
    queuedCmd.cmd_type = cmdType;
    queuedCmd.arg0     = arg0;
    queuedCmd.reserved = 0;
    queuedCmd.arg32    = arg32;
    queuedCmd.crc16    = computeCrc16(
        reinterpret_cast<const uint8_t*>(&queuedCmd),
        sizeof(CommandPacket) - sizeof(uint16_t)
    );
    rxCmdQueued = true;
    queuedCmdRetries = 3;
    dumpAbortRequested = false;
}

void sendDumpAckPacket(uint32_t nextChunkOrAbort) {
    CommandPacket ack{};
    ack.sync0    = TELEM_SYNC_0;
    ack.sync1    = CMD_SYNC_1;
    ack.cmd_id   = nextCmdId++;
    if (nextCmdId == 0) nextCmdId = 1;
    ack.cmd_type = LORA_CMD_DUMP_ACK;
    ack.arg0     = 0;
    ack.reserved = 0;
    ack.arg32    = nextChunkOrAbort;
    ack.crc16    = computeCrc16(
        reinterpret_cast<const uint8_t*>(&ack),
        sizeof(CommandPacket) - sizeof(uint16_t)
    );
    delay(6);
    radio.standby();
    radio.setFrequency(dumpFreqMhz, true);
    radio.transmit(reinterpret_cast<uint8_t*>(&ack), sizeof(CommandPacket));
    rxPacketFlag = false;
}

void emitLoraAckJson(const AckPacket& ack) {
    char buf[256];
    snprintf(
        buf,
        sizeof(buf),
        "{\"type\":\"lora_ack\",\"cmd_id\":%u,\"cmd_type\":%u,\"status\":%u,"
        "\"rec_ch\":%u,\"flash_records\":%lu,\"flash_used\":%lu,\"total_chunks\":%u,\"gs\":\"%s\"}",
        ack.cmd_id,
        ack.cmd_type,
        ack.status,
        ack.rec_ch,
        static_cast<unsigned long>(ack.flash_records),
        static_cast<unsigned long>(ack.flash_used),
        ack.total_chunks,
        STATION_NAME
    );
    emitLine(buf);
}

void emitDumpDone(bool aborted) {
    char buf[160];
    snprintf(
        buf,
        sizeof(buf),
        "{\"type\":\"lora_dump_done\",\"chunks\":%u,\"total\":%u,\"aborted\":%s,\"gs\":\"%s\"}",
        dumpChunksReceived,
        dumpTotalChunks,
        aborted ? "true" : "false",
        STATION_NAME
    );
    emitLine(buf);
}

bool executeUplinkCommandExchange(float freqMhz, bool useRecoveryPhy) {
    if (!rxCmdQueued) {
        return false;
    }

    uint32_t turnaroundMs = useRecoveryPhy ? AFH_CMD_TURNAROUND_REC_MS : AFH_CMD_TURNAROUND_PAD_MS;
    uint32_t ackTimeoutMs = useRecoveryPhy ? 650UL : 95UL;

    delay(turnaroundMs);
    setRxPhyMode(useRecoveryPhy ? PHY_RECOVERY_LR : PHY_FLIGHT_AFH);
    radio.standby();
    radio.setFrequency(freqMhz, true);
    radio.setOutputPower(LORA_POWER_DBM);
    radio.transmit(reinterpret_cast<uint8_t*>(&queuedCmd), sizeof(CommandPacket));

    // Wait for AckPacket
    rxPacketFlag = false;
    radio.startReceive();
    uint32_t waitStart = millis();
    bool gotAck = false;
    AckPacket ack{};

    while (millis() - waitStart < ackTimeoutMs) {
        if (rxPacketFlag) {
            rxPacketFlag = false;
            size_t len = radio.getPacketLength();
            if (len == sizeof(AckPacket)) {
                int16_t st = radio.readData(reinterpret_cast<uint8_t*>(&ack), sizeof(AckPacket));
                if (st == RADIOLIB_ERR_NONE &&
                    ack.sync0 == TELEM_SYNC_0 &&
                    ack.sync1 == ACK_SYNC_1) {
                    uint16_t expCrc = computeCrc16(
                        reinterpret_cast<const uint8_t*>(&ack),
                        sizeof(AckPacket) - sizeof(uint16_t)
                    );
                    if (ack.crc16 == expCrc) {
                        gotAck = true;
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

    if (gotAck) {
        rxCmdQueued = false;
        queuedCmdRetries = 0;
        if (ack.cmd_type == LORA_CMD_SET_REC_CH && ack.status == ACK_OK && ack.rec_ch < AFH_NUM_CHANNELS) {
            preferredRecoveryCh = ack.rec_ch;
        }
        emitLoraAckJson(ack);

        // If DUMP_START succeeded, immediately enter high-speed SF7/250k dump mode
        if (ack.cmd_type == LORA_CMD_DUMP_START && ack.status == ACK_OK && ack.total_chunks > 0) {
            dumpFreqMhz        = freqMhz;
            dumpExpectedChunk  = static_cast<uint16_t>(queuedCmd.arg32);
            dumpTotalChunks    = ack.total_chunks;
            dumpChunksReceived = 0;
            dumpAbortRequested = false;
            dumpLastRxMs       = millis();
            rxState            = RX_LORA_DUMP;
            setRxPhyMode(PHY_FLIGHT_AFH);
            radio.standby();
            radio.setFrequency(dumpFreqMhz, true);
            rxPacketFlag = false;
            radio.startReceive();
            return true;
        }
        return false;
    }

    if (queuedCmdRetries > 0) {
        queuedCmdRetries--;
    }
    if (queuedCmdRetries == 0) {
        rxCmdQueued = false;
        char errBuf[160];
        snprintf(
            errBuf,
            sizeof(errBuf),
            "{\"type\":\"lora_ack\",\"cmd_id\":%u,\"cmd_type\":%u,\"status\":255,\"error\":\"timeout\",\"gs\":\"%s\"}",
            queuedCmd.cmd_id,
            queuedCmd.cmd_type,
            STATION_NAME
        );
        emitLine(errBuf);
    }
    return false;
}

void serviceRxAfh() {
    if (rxState == RX_LORA_DUMP) {
        if (dumpAbortRequested || (millis() - dumpLastRxMs > 4500UL)) {
            emitDumpDone(true);
            dumpAbortRequested = false;
            rxRecSlotIdx = 0;
            searchCheckRecoveryNext = false;
            enterRxSearch(afhFirstActiveHop(rxChannelMask), AFH_SEARCH_DWELL_MS);
        }
        return;
    }

    if (rxState == RX_LOCKED_ACTIVE) {
        uint32_t graceUs = headerGraceUsed ? AFH_HEADER_EXTRA_GRACE_US : AFH_MISS_GRACE_US;
        uint32_t deadlineUs = expectedNextRxDoneUs + graceUs;
        if (static_cast<int32_t>(micros() - deadlineUs) < 0) {
            return;
        }

        if (!headerGraceUsed && (radio.getIrqFlags() & RADIOLIB_SX126X_IRQ_HEADER_VALID)) {
            headerGraceUsed = true;
            return;
        }

        missedHops++;
        if (missedHops >= AFH_LOCK_MISS_LIMIT) {
            rxLockLosses++;
            rxRecSlotIdx = 0;
            hasAfterNextHop = false;
            bool allowRec = (lastActiveTelemMs == 0) || ((millis() - lastActiveTelemMs) >= AFH_RECOVERY_GUARD_MS);
            searchCheckRecoveryNext = allowRec;
            uint8_t startHop = stationSearchStartHop();
            uint32_t dwell = (startHop == 0) ? AFH_ANCHOR_DWELL_MS : AFH_SEARCH_DWELL_MS;
            enterRxSearch(startHop, dwell);
            return;
        }

        expectedNextRxDoneUs += AFH_SLOT_US;
        if (missedHops == 1 && hasAfterNextHop) {
            hasAfterNextHop = false;
            tuneRxToHop(rxAfterNextHopIdx);
        } else {
            hasAfterNextHop = false;
            tuneRxToHop(afhNextActiveHop(rxHopIdx, rxChannelMask));
        }
    } else if (rxState == RX_LOCKED_STANDBY) {
        if (millis() - lastValidRxMs > 7500UL) {
            rxRecSlotIdx = 0;
            searchCheckRecoveryNext = true;
            enterRxSearch(static_cast<uint8_t>((rxHopIdx + 1) & 0x0F), AFH_SEARCH_DWELL_MS);
        }
    } else if (rxState == RX_LOCKED_RECOVERY) {
        if (millis() - lastValidRxMs > 30000UL) {
            rxState = RX_SEARCH;
            searchDwellStartMs = millis();
            searchDwellLimitMs = RECOVERY_SEARCH_DWELL_MS;
            tuneRxRecoveryChannel(static_cast<uint8_t>(rxRecSlotIdx + 1));
        }
    } else {
        // RX_SEARCH
        uint32_t elapsedMs = millis() - searchDwellStartMs;
        bool allowRecCheck = (lastActiveTelemMs == 0) || ((millis() - lastActiveTelemMs) >= AFH_RECOVERY_GUARD_MS);

        if (rxPhyMode == PHY_RECOVERY_LR) {
            if (elapsedMs >= searchDwellLimitMs) {
                uint8_t nextSlot = static_cast<uint8_t>(rxRecSlotIdx + 1);
                if (recoveryHuntForced) {
                    searchDwellStartMs = millis();
                    searchDwellLimitMs = RECOVERY_SEARCH_DWELL_MS;
                    tuneRxRecoveryChannel(nextSlot);
                } else {
                    rxRecSlotIdx = nextSlot;
                    searchCheckRecoveryNext = false;
                    uint8_t nextHop = static_cast<uint8_t>((rxHopIdx + 1) & 0x0F);
                    uint32_t nextDwell = (nextHop == 0) ? AFH_ANCHOR_DWELL_MS : AFH_SEARCH_DWELL_MS;
                    enterRxSearch(nextHop, nextDwell);
                }
            }
            return;
        }

        // PHY_FLIGHT_AFH search
        if (allowRecCheck &&
            searchDwellLimitMs == AFH_ANCHOR_DWELL_MS &&
            elapsedMs >= AFH_SEARCH_DWELL_MS &&
            radio.getRSSI(false) >= AFH_NOISE_BLACKLIST_DBM) {
            searchCheckRecoveryNext = true;
            elapsedMs = searchDwellLimitMs;
        }

        if (elapsedMs >= searchDwellLimitMs) {
            if (allowRecCheck && (searchCheckRecoveryNext || (rxHopIdx % 4) == 0)) {
                searchCheckRecoveryNext = false;
                searchDwellStartMs = millis();
                searchDwellLimitMs = RECOVERY_SEARCH_DWELL_MS;
                tuneRxRecoveryChannel(rxRecSlotIdx);
                return;
            }
            uint8_t nextHop = static_cast<uint8_t>((rxHopIdx + 1) & 0x0F);
            uint32_t nextDwell = (nextHop == 0) ? AFH_ANCHOR_DWELL_MS : AFH_SEARCH_DWELL_MS;
            enterRxSearch(nextHop, nextDwell);
        }
    }
}

void formatAfhStatus(char* buf, size_t bufLen) {
    const char* stateStr = (rxState == RX_LOCKED_ACTIVE)   ? "LOCKED_ACTIVE"   :
                           (rxState == RX_LOCKED_STANDBY)  ? "LOCKED_STANDBY"  :
                           (rxState == RX_LOCKED_RECOVERY) ? "LOCKED_RECOVERY" :
                           (rxState == RX_LORA_DUMP)       ? "LORA_DUMP"       :
                                                             "SEARCH";
    const char* phyStr = (rxPhyMode == PHY_RECOVERY_LR) ? "SF10/125k" : "SF7/500k";
    uint8_t ch = (rxPhyMode == PHY_RECOVERY_LR)
        ? currentRecoveryChId()
        : afhHopToChannel(rxHopIdx);
    float freq = AFH_CHANNELS_MHZ[ch];
    snprintf(
        buf,
        bufLen,
        "AFH state=%s phy=%s ch=%u freq=%.1f mask=0x%X active=%u missed=%u hops=%lu losses=%lu name=%s",
        stateStr,
        phyStr,
        ch,
        freq,
        rxChannelMask,
        afhCountActive(rxChannelMask),
        missedHops,
        static_cast<unsigned long>(rxTotalHops),
        static_cast<unsigned long>(rxLockLosses),
        STATION_NAME
    );
}

void handleScanNoiseCommand(bool fromBle) {
    auto reply = [fromBle](const char* s) {
        if (fromBle) bleuart.println(s);
        else Serial.println(s);
    };
    if (!radioReady) {
        reply("NOISE_ERR RADIO_NOT_READY");
        return;
    }

    RxPhyMode prevPhy = rxPhyMode;
    uint8_t prevHop = rxHopIdx;
    uint8_t prevRecSlot = rxRecSlotIdx;

    setRxPhyMode(PHY_FLIGHT_AFH);
    float medians[AFH_NUM_CHANNELS] = {};
    for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
        radio.standby();
        radio.setFrequency(AFH_CHANNELS_MHZ[c], true);
        radio.startReceive(RADIOLIB_SX126X_RX_TIMEOUT_INF, 0, 0, 0);
        delayMicroseconds(AFH_RSSI_SETTLE_US);
        float samples[AFH_RSSI_SAMPLE_COUNT] = {};
        for (uint8_t s = 0; s < AFH_RSSI_SAMPLE_COUNT; ++s) {
            samples[s] = radio.getRSSI(false);
            if (s + 1 < AFH_RSSI_SAMPLE_COUNT) delayMicroseconds(AFH_RSSI_SAMPLE_GAP_US);
        }
        medians[c] = afhMedian5(samples);
    }

    // Compute adaptive band median threshold
    float sorted[AFH_NUM_CHANNELS];
    for (uint8_t i = 0; i < AFH_NUM_CHANNELS; ++i) sorted[i] = medians[i];
    for (uint8_t i = 1; i < AFH_NUM_CHANNELS; ++i) {
        float key = sorted[i];
        int8_t j = static_cast<int8_t>(i) - 1;
        while (j >= 0 && sorted[j] > key) {
            sorted[j + 1] = sorted[j];
            j--;
        }
        sorted[j + 1] = key;
    }
    float bandMed = 0.5f * (sorted[AFH_NUM_CHANNELS / 2 - 1] + sorted[AFH_NUM_CHANNELS / 2]);
    float thr = bandMed + AFH_ADAPTIVE_MARGIN_DB;
    if (thr < AFH_NOISE_BLACKLIST_MIN_DBM) thr = AFH_NOISE_BLACKLIST_MIN_DBM;
    if (thr > AFH_NOISE_BLACKLIST_MAX_DBM) thr = AFH_NOISE_BLACKLIST_MAX_DBM;

    uint16_t cleanMask = AFH_ALL_CHANNELS_MASK;
    for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
        if (medians[c] >= thr) {
            cleanMask &= static_cast<uint16_t>(~(1u << c));
        }
    }
    while (afhCountActive(cleanMask) < AFH_MIN_ACTIVE_CHANNELS) {
        uint8_t quietest = 0;
        float best = 100.0f;
        for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
            if ((cleanMask & (1u << c)) == 0 && medians[c] < best) {
                best = medians[c];
                quietest = c;
            }
        }
        cleanMask |= static_cast<uint16_t>(1u << quietest);
    }

    // Restore radio state
    if (prevPhy == PHY_RECOVERY_LR) {
        tuneRxRecoveryChannel(prevRecSlot);
    } else {
        tuneRxToHop(prevHop);
    }

    char buf[256];
    int pos = snprintf(buf, sizeof(buf), "NOISE ");
    for (uint8_t c = 0; c < AFH_NUM_CHANNELS && pos < static_cast<int>(sizeof(buf)) - 48; ++c) {
        pos += snprintf(buf + pos, sizeof(buf) - pos, "%s%.1f", (c > 0) ? "," : "", medians[c]);
    }
    snprintf(buf + pos, sizeof(buf) - pos, " clean=0x%X name=%s", cleanMask, STATION_NAME);
    reply(buf);
}

void handleTextCommand(const String& cmd, bool fromBle) {
    auto reply = [fromBle](const char* s) {
        if (fromBle) bleuart.println(s);
        else Serial.println(s);
    };

    if (cmd == "PING") {
        char pongBuf[48];
        snprintf(pongBuf, sizeof(pongBuf), "PONG_GROUND_RX %s", STATION_NAME);
        reply(pongBuf);
    } else if (cmd == "NAME") {
        char nameBuf[48];
        snprintf(nameBuf, sizeof(nameBuf), "NAME %s", STATION_NAME);
        reply(nameBuf);
    } else if (cmd == "AFH") {
        char statusBuf[192];
        formatAfhStatus(statusBuf, sizeof(statusBuf));
        reply(statusBuf);
    } else if (cmd == "SCAN_NOISE") {
        handleScanNoiseCommand(fromBle);
    } else if (cmd == "RECOVERY") {
        recoveryHuntForced = true;
        rxRecSlotIdx = 0;
        enterRxSearch(0, RECOVERY_SEARCH_DWELL_MS);
        reply("RECOVERY_HUNT_ON");
    } else if (cmd == "NORMAL") {
        recoveryHuntForced = false;
        rxRecSlotIdx = 0;
        searchCheckRecoveryNext = false;
        uint8_t startHop = stationSearchStartHop();
        enterRxSearch(startHop, (startHop == 0) ? AFH_ANCHOR_DWELL_MS : AFH_SEARCH_DWELL_MS);
        reply("RECOVERY_HUNT_OFF");
    } else if (cmd.startsWith("CMD_SET_GS_MASK ")) {
        String arg = cmd.substring(16);
        arg.trim();
        uint32_t maskVal = static_cast<uint32_t>(strtoul(arg.c_str(), nullptr, 0)) & 0xFFFFu;
        if (afhCountActive(static_cast<uint16_t>(maskVal)) >= AFH_MIN_ACTIVE_CHANNELS) {
            queueLoraCommand(LORA_CMD_SET_GS_MASK, 0, maskVal);
            reply("CMD_QUEUED SET_GS_MASK");
        } else {
            reply("CMD_ERR BAD_MASK");
        }
    } else if (cmd.startsWith("CMD_SET_REC_CH ")) {
        int ch = cmd.substring(15).toInt();
        if (ch >= 0 && ch < AFH_NUM_CHANNELS) {
            preferredRecoveryCh = static_cast<uint8_t>(ch);
            queueLoraCommand(LORA_CMD_SET_REC_CH, static_cast<uint8_t>(ch), 0);
            reply("CMD_QUEUED SET_REC_CH");
        } else {
            reply("CMD_ERR BAD_CH");
        }
    } else if (cmd == "CMD_ERASE_FLASH") {
        queueLoraCommand(LORA_CMD_ERASE_FLASH, LORA_CMD_ERASE_MAGIC, 0);
        reply("CMD_QUEUED ERASE_FLASH");
    } else if (cmd == "CMD_GET_INFO") {
        queueLoraCommand(LORA_CMD_GET_INFO, 0, 0);
        reply("CMD_QUEUED GET_INFO");
    } else if (cmd.startsWith("CMD_DUMP_START")) {
        uint32_t startChunk = 0;
        if (cmd.length() > 15) {
            startChunk = static_cast<uint32_t>(cmd.substring(15).toInt());
        }
        queueLoraCommand(LORA_CMD_DUMP_START, 0, startChunk);
        reply("CMD_QUEUED DUMP_START");
    } else if (cmd == "CMD_DUMP_ABORT") {
        dumpAbortRequested = true;
        if (rxCmdQueued && queuedCmd.cmd_type == LORA_CMD_DUMP_START) {
            rxCmdQueued = false;
        }
        reply("CMD_ABORT_OK");
    }
}

// ============================================================================
// USB Serial Command Interface (921600 baud)
// ============================================================================
void processSerialCommands() {
    while (Serial.available() > 0) {
        char c = static_cast<char>(Serial.read());
        if (c == '\r') {
            continue;
        }
        if (c == '\n') {
            serialCmdBuf.trim();
            if (serialCmdBuf.length() > 0) {
                handleTextCommand(serialCmdBuf, false);
            }
            serialCmdBuf = "";
        } else if (serialCmdBuf.length() < 64) {
            serialCmdBuf += c;
        }
    }
}

void processBleCommands() {
    while (bleuart.available() > 0) {
        char c = static_cast<char>(bleuart.read());
        if (c == '\r') {
            continue;
        }
        if (c == '\n') {
            bleCmdBuf.trim();
            if (bleCmdBuf.length() > 0) {
                handleTextCommand(bleCmdBuf, true);
            }
            bleCmdBuf = "";
        } else if (bleCmdBuf.length() < 64) {
            bleCmdBuf += c;
        }
    }
}

void setupBleUart() {
    Bluefruit.configPrphBandwidth(BANDWIDTH_MAX);
    Bluefruit.begin();
    Bluefruit.setTxPower(4);
    Bluefruit.setName(STATION_NAME);

    bleuart.begin();

    Bluefruit.Advertising.addFlags(BLE_GAP_ADV_FLAGS_LE_ONLY_GENERAL_DISC_MODE);
    Bluefruit.Advertising.addTxPower();
    Bluefruit.Advertising.addService(bleuart);
    Bluefruit.ScanResponse.addName();
    Bluefruit.Advertising.restartOnDisconnect(true);
    Bluefruit.Advertising.setInterval(32, 244);
    Bluefruit.Advertising.setFastTimeout(30);
    Bluefruit.Advertising.start(0);
}

// ============================================================================
// Setup & Main Loop
// ============================================================================
void setup() {
    Serial.begin(921600);
    delay(200);

    setupBleUart();

#ifdef LED_GREEN
    pinMode(LED_GREEN, OUTPUT);
    digitalWrite(LED_GREEN, HIGH); // Active-LOW: HIGH = OFF
#endif
#ifdef LED_RED
    pinMode(LED_RED, OUTPUT);
    digitalWrite(LED_RED, HIGH); // Active-LOW: HIGH = OFF
#endif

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
        uint8_t startHop = stationSearchStartHop();
        searchDwellStartMs = millis();
        searchDwellLimitMs = (startHop == 0) ? AFH_ANCHOR_DWELL_MS : AFH_SEARCH_DWELL_MS;
        tuneRxToHop(startHop); // Staggered start hop across GS-1..GS-4
    }
}

void updateStatusLed() {
    uint32_t now = millis();
    uint32_t phase = now % 1000; // 1 Hz cycle
    uint32_t timeoutMs = (rxState == RX_LOCKED_RECOVERY) ? RECOVERY_LINK_TIMEOUT_MS :
                         (rxState == RX_LOCKED_STANDBY)  ? 6500UL : 1000UL;
    bool linkActive = (lastValidRxMs != 0) && ((now - lastValidRxMs) <= timeoutMs);

    if (linkActive) {
        // Green double-blink at 1 Hz: ON [0..80), OFF [80..160), ON [160..240), OFF [240..1000)
        bool greenOn = (phase < 80) || (phase >= 160 && phase < 240);
#ifdef LED_GREEN
        digitalWrite(LED_GREEN, greenOn ? LOW : HIGH);
#endif
#ifdef LED_RED
        digitalWrite(LED_RED, HIGH);
#endif
    } else {
        // Red 1 Hz blink when no packets are being received: ON [0..200), OFF [200..1000)
        bool redOn = (phase < 200);
#ifdef LED_GREEN
        digitalWrite(LED_GREEN, HIGH);
#endif
#ifdef LED_RED
        digitalWrite(LED_RED, redOn ? LOW : HIGH);
#endif
    }
}

void loop() {
    processSerialCommands();
    processBleCommands();
    updateStatusLed();

    if (!radioReady) {
        return;
    }

    if (!rxPacketFlag) {
        serviceRxAfh();
        return;
    }

    uint32_t rxDoneUs = rxDoneTimestampUs;
    rxPacketFlag = false;

    size_t len = radio.getPacketLength();
    bool packetHandled = false;
    if (len == sizeof(TelemetryPacket)) {
        TelemetryPacket pkt{};
        int16_t state = radio.readData(reinterpret_cast<uint8_t*>(&pkt), sizeof(TelemetryPacket));

        if (state == RADIOLIB_ERR_NONE &&
            pkt.sync0 == TELEM_SYNC_0 &&
            pkt.sync1 == TELEM_SYNC_1) {

            uint16_t expectedCrc = computeCrc16(
                reinterpret_cast<const uint8_t*>(&pkt),
                sizeof(TelemetryPacket) - sizeof(uint16_t)
            );

            if (pkt.crc16 == expectedCrc) {
                float rssi = radio.getRSSI();
                float snr  = radio.getSNR();
                lastValidRxMs = millis();

                uint8_t pktCurHop  = afhUnpackCurHop(pkt.hop_info);
                uint8_t pktNextHop = afhUnpackNextHop(pkt.hop_info);
                uint8_t pktCh      = afhHopToChannel(pktCurHop);
                float   pktFreqMhz = AFH_CHANNELS_MHZ[pktCh];
                bool    cmdWin     = (pkt.tx_flags & TX_FLAG_CMD_WINDOW) != 0;
                bool    armed      = (pkt.tx_flags & TX_FLAG_FLIGHT_ARMED) != 0;
                bool    hasFlash   = (pkt.tx_flags & TX_FLAG_FLASH_HAS_DATA) != 0;
                uint8_t txRecCh    = afhUnpackRecCh(pkt.tx_flags);
                bool    gpsOk      = afhUnpackGpsValid(pkt.gps_info);
                uint8_t gpsSats    = afhUnpackGpsSats(pkt.gps_info);
                float   ax         = static_cast<float>(pkt.ax_mg) * 0.001f;
                float   ay         = static_cast<float>(pkt.ay_mg) * 0.001f;
                float   az         = static_cast<float>(pkt.az_mg) * 0.001f;
                float   gx         = static_cast<float>(pkt.gx_d10) * 0.1f;
                float   gy         = static_cast<float>(pkt.gy_d10) * 0.1f;
                float   gz         = static_cast<float>(pkt.gz_d10) * 0.1f;
                float   vbat       = static_cast<float>(pkt.vbat_mv) * 0.001f;

                rxAfterNextHopIdx = afhUnpackAfterNextHop(pkt.hop_lookahead);
                hasAfterNextHop   = (pktNextHop != pktCurHop);
                if (pktNextHop != pktCurHop) {
                    lastActiveTelemMs = millis();
                }
                if (pkt.channel_mask != 0) {
                    rxChannelMask = pkt.channel_mask;
                }

                // Emit compact combined IMU + VBAT + GPS + AFH telemetry JSON
                char jsonBuf[448];
                snprintf(
                    jsonBuf,
                    sizeof(jsonBuf),
                    "{\"type\":\"telem\",\"pkt\":%lu,\"ts\":%lu,"
                    "\"ax\":%.3f,\"ay\":%.3f,\"az\":%.3f,"
                    "\"gx\":%.1f,\"gy\":%.1f,\"gz\":%.1f,"
                    "\"vbat\":%.3f,\"rssi\":%.1f,\"snr\":%.1f,"
                    "\"ch\":%u,\"freq\":%.1f,\"mask\":%u,"
                    "\"rec_ch\":%u,\"armed\":%u,\"has_flash\":%u,"
                    "\"lat\":%.7f,\"lon\":%.7f,\"alt_m\":%.2f,\"sats\":%u,\"gps_ok\":%u,\"gs\":\"%s\"}",
                    static_cast<unsigned long>(pkt.packet_id),
                    static_cast<unsigned long>(pkt.timestamp_ms),
                    ax, ay, az,
                    gx, gy, gz,
                    vbat, rssi, snr,
                    pktCh, pktFreqMhz, rxChannelMask,
                    txRecCh, armed ? 1u : 0u, hasFlash ? 1u : 0u,
                    static_cast<double>(pkt.lat_e7) * 1e-7,
                    static_cast<double>(pkt.lon_e7) * 1e-7,
                    static_cast<double>(pkt.alt_mm) * 1e-3,
                    gpsSats,
                    gpsOk ? 1u : 0u,
                    STATION_NAME
                );

                missedHops = 0;
                if (cmdWin && rxCmdQueued) {
                    emitLine(jsonBuf);
                    bool enteredDump = executeUplinkCommandExchange(pktFreqMhz, false);
                    if (!enteredDump) {
                        if (pktNextHop == pktCurHop) {
                            rxState = RX_LOCKED_STANDBY;
                            tuneRxToHop(pktCurHop);
                        } else {
                            rxState = RX_LOCKED_ACTIVE;
                            expectedNextRxDoneUs = rxDoneUs + (2UL * AFH_SLOT_US);
                            tuneRxToHop(pktNextHop);
                        }
                    }
                    packetHandled = true;
                } else {
                    // Retune immediately BEFORE Serial/BLE printing to protect inter-packet margin
                    if (pktNextHop == pktCurHop) {
                        rxState = RX_LOCKED_STANDBY;
                        tuneRxToHop(pktCurHop);
                    } else {
                        rxState = RX_LOCKED_ACTIVE;
                        expectedNextRxDoneUs = rxDoneUs + (cmdWin ? (2UL * AFH_SLOT_US) : AFH_SLOT_US);
                        tuneRxToHop(pktNextHop);
                    }
                    packetHandled = true;
                    emitLine(jsonBuf);
                }
            }
        }
    } else if (len == sizeof(RecoveryPacket)) {
        RecoveryPacket rpkt{};
        int16_t state = radio.readData(reinterpret_cast<uint8_t*>(&rpkt), sizeof(RecoveryPacket));

        if (state == RADIOLIB_ERR_NONE &&
            rpkt.sync0 == TELEM_SYNC_0 &&
            rpkt.sync1 == RECOVERY_SYNC_1) {

            uint16_t expectedCrc = computeCrc16(
                reinterpret_cast<const uint8_t*>(&rpkt),
                sizeof(RecoveryPacket) - sizeof(uint16_t)
            );

            if (rpkt.crc16 == expectedCrc) {
                float rssi = radio.getRSSI();
                float snr  = radio.getSNR();
                lastValidRxMs = millis();

                uint8_t recChId  = recoveryUnpackChId(rpkt.flags);
                float   recFreq  = AFH_CHANNELS_MHZ[recChId];
                bool    gpsOk    = (rpkt.flags & REC_FLAG_GPS_VALID) != 0;
                bool    lowBat   = (rpkt.flags & REC_FLAG_LOW_BAT) != 0;
                bool    cmdWin   = (rpkt.flags & REC_FLAG_CMD_WINDOW) != 0;

                // Emit Mission-Control-compatible NDJSON with recovery & GPS fields
                char jsonBuf[384];
                snprintf(
                    jsonBuf,
                    sizeof(jsonBuf),
                    "{\"type\":\"telem\",\"mode\":\"RECOVERY\",\"pkt\":%lu,\"ts\":%lu,"
                    "\"ax\":0.0,\"ay\":0.0,\"az\":1.0,\"gx\":0.0,\"gy\":0.0,\"gz\":0.0,"
                    "\"vbat\":%.3f,\"rssi\":%.1f,\"snr\":%.1f,"
                    "\"ch\":%u,\"freq\":%.1f,\"rec_ch\":%u,\"lat\":%.7f,\"lon\":%.7f,"
                    "\"alt_m\":%.2f,\"sats\":%u,\"fix_age_s\":%u,\"gps_ok\":%u,\"low_bat\":%u,\"gs\":\"%s\"}",
                    static_cast<unsigned long>(rpkt.packet_id),
                    static_cast<unsigned long>(rpkt.timestamp_ms),
                    rpkt.vbat, rssi, snr,
                    recChId, recFreq, recChId,
                    static_cast<double>(rpkt.lat_e7) * 1e-7,
                    static_cast<double>(rpkt.lon_e7) * 1e-7,
                    static_cast<double>(rpkt.alt_mm) * 1e-3,
                    rpkt.gps_sats,
                    rpkt.fix_age_s,
                    gpsOk ? 1u : 0u,
                    lowBat ? 1u : 0u,
                    STATION_NAME
                );
                emitLine(jsonBuf);

                missedHops = 0;
                if (cmdWin && rxCmdQueued) {
                    bool enteredDump = executeUplinkCommandExchange(recFreq, true);
                    if (!enteredDump) {
                        rxState = RX_LOCKED_RECOVERY;
                        tuneRxRecoveryDirectCh(preferredRecoveryCh);
                    }
                } else {
                    rxState = RX_LOCKED_RECOVERY;
                    tuneRxRecoveryDirectCh(recChId);
                }
                packetHandled = true;
            }
        }
    } else if (len == sizeof(DumpChunkPacket)) {
        DumpChunkPacket cp{};
        int16_t state = radio.readData(reinterpret_cast<uint8_t*>(&cp), sizeof(DumpChunkPacket));
        if (state == RADIOLIB_ERR_NONE &&
            cp.sync0 == TELEM_SYNC_0 &&
            cp.sync1 == DUMP_SYNC_1) {
            uint16_t expectedCrc = computeCrc16(
                reinterpret_cast<const uint8_t*>(&cp),
                sizeof(DumpChunkPacket) - sizeof(uint16_t)
            );
            if (cp.crc16 == expectedCrc && cp.rec_count <= LORA_DUMP_RECS_PER_CHUNK) {
                dumpLastRxMs = millis();
                dumpTotalChunks = cp.total_chunks;

                if (dumpAbortRequested) {
                    sendDumpAckPacket(0xFFFFFFFFUL);
                    emitDumpDone(true);
                    dumpAbortRequested = false;
                    rxRecSlotIdx = 0;
                    enterRxSearch(afhFirstActiveHop(rxChannelMask), AFH_SEARCH_DWELL_MS);
                    packetHandled = true;
                } else {
                    if (cp.chunk_idx == dumpExpectedChunk) {
                        // Emit chunk records as compact JSON array
                        char jsonBuf[768];
                        int pos = snprintf(
                            jsonBuf,
                            sizeof(jsonBuf),
                            "{\"type\":\"lora_dump_chunk\",\"idx\":%u,\"total\":%u,\"recs\":[",
                            cp.chunk_idx,
                            cp.total_chunks
                        );
                        for (uint8_t i = 0; i < cp.rec_count && pos < static_cast<int>(sizeof(jsonBuf)) - 96; ++i) {
                            const FlashRecord& r = cp.recs[i];
                            pos += snprintf(
                                jsonBuf + pos,
                                sizeof(jsonBuf) - pos,
                                "%s[%lu,%.4f,%.4f,%.4f,%.3f,%.3f,%.3f,%.3f]",
                                (i > 0) ? "," : "",
                                static_cast<unsigned long>(r.timestamp_ms),
                                r.ax, r.ay, r.az, r.gx, r.gy, r.gz, r.vbat
                            );
                        }
                        snprintf(jsonBuf + pos, sizeof(jsonBuf) - pos, "]}");
                        Serial.println(jsonBuf);
                        dumpExpectedChunk++;
                        dumpChunksReceived++;
                    }

                    uint32_t nextChunk = static_cast<uint32_t>(dumpExpectedChunk);
                    sendDumpAckPacket(nextChunk);

                    if (dumpExpectedChunk >= cp.total_chunks) {
                        emitDumpDone(false);
                        rxRecSlotIdx = 0;
                        searchCheckRecoveryNext = false;
                        enterRxSearch(afhFirstActiveHop(rxChannelMask), AFH_SEARCH_DWELL_MS);
                    } else {
                        rxPacketFlag = false;
                        radio.startReceive();
                    }
                    packetHandled = true;
                }
            }
        }
    } else if (len > 0) {
        // Drain unexpected packet lengths from radio FIFO
        uint8_t discard[256];
        size_t toRead = (len < sizeof(discard)) ? len : sizeof(discard);
        radio.readData(discard, toRead);
    }

    if (!packetHandled) {
        radio.startReceive();
    }
}
