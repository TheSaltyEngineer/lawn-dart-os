#include <Arduino.h>
#include <SPI.h>
#include <Wire.h>
#include <RadioLib.h>
#include <LSM6DS3.h>
#include <Adafruit_SPIFlash.h>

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
// LoRa Radio Parameters (915 MHz US ISM)
// ============================================================================
constexpr float   LORA_FREQ_MHZ   = 915.0f;
constexpr float   LORA_BW_KHZ     = 250.0f;   // 250.0 kHz for low latency + solid link margin
constexpr uint8_t LORA_SF         = 7;
constexpr uint8_t LORA_CR         = 5;        // 4/5 coding rate
constexpr int8_t  LORA_POWER_DBM  = 22;
constexpr float   LORA_TCXO_VOLTS = 1.8f;

// ============================================================================
// Dual-Rate Pipeline Timing & Standby Mode
// ============================================================================
constexpr uint32_t IMU_INTERVAL_US         = 10000; // 100 Hz (10 ms) in Active Mode
constexpr uint8_t  LORA_TX_DIVIDER         = 5;     // 100 Hz / 5 = 20 Hz LoRa telemetry
constexpr uint32_t STANDBY_IDLE_TIMEOUT_MS = 60000; // Enter standby after 60s stationary
constexpr uint32_t STANDBY_BEACON_MS       = 5000;  // 0.2 Hz low-power heartbeat beacon in standby
constexpr float    STANDBY_WAKE_ACCEL_G    = 0.35f; // | |a| - 1g | >= 0.35g wakes immediately
constexpr float    STANDBY_WAKE_GYRO_DPS   = 12.0f; // |gyro| >= 12 dps wakes immediately

// ============================================================================
// Telemetry Binary Packet (40 bytes packed)
// ============================================================================
// Sync header: 0x4C ('L' for Lawn Dart), 0x01 (protocol v1; spec "0xLD, 0x01")
constexpr uint8_t TELEM_SYNC_0 = 0x4C;
constexpr uint8_t TELEM_SYNC_1 = 0x01;

struct __attribute__((packed)) TelemetryPacket {
    uint8_t  sync0;
    uint8_t  sync1;
    uint32_t packet_id;
    uint32_t timestamp_ms;
    float    ax;
    float    ay;
    float    az;
    float    gx;
    float    gy;
    float    gz;
    float    vbat;
    uint16_t crc16;
};

static_assert(sizeof(TelemetryPacket) == 40, "TelemetryPacket must be 40 bytes");

// ============================================================================
// QSPI Flash Log Format (32 bytes/record -> 8 records per 256-byte page)
// ============================================================================
struct __attribute__((packed)) FlashRecord {
    uint32_t timestamp_ms;
    float    ax;
    float    ay;
    float    az;
    float    gx;
    float    gy;
    float    gz;
    float    vbat;
};

static_assert(sizeof(FlashRecord) == 32, "FlashRecord must be 32 bytes");

constexpr uint32_t FLASH_PAGE_SIZE    = 256;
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

volatile bool txFinishedFlag = true;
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
bool     autoStandbyEnabled = true;
uint32_t lastMotionMs       = 0;
uint32_t lastBeaconMs       = 0;

String serialCmdBuf;

// ============================================================================
// Helpers: CRC-16/CCITT-FALSE & 3-Sample Median Spike Filter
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

uint16_t computeCrc16(const uint8_t* data, size_t len) {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; ++i) {
        crc ^= static_cast<uint16_t>(data[i]) << 8;
        for (uint8_t b = 0; b < 8; ++b) {
            if (crc & 0x8000) {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    return crc;
}

// ============================================================================
// Radio ISR
// ============================================================================
void onRadioTxDone() {
    txFinishedFlag = true;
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
    if (inStandby) return;
    flushFlashPageBuffer();
    if (radioReady) {
        radio.sleep();
    }
    inStandby = true;
    lastBeaconMs = millis();
#ifdef LED_GREEN
    analogWrite(LED_GREEN, 255);
#endif
}

void exitStandby() {
    if (!inStandby) return;
    inStandby = false;
    lastMotionMs = millis();
    if (radioReady) {
        radio.standby();
        radio.setOutputPower(LORA_POWER_DBM);
    }
    nextSampleUs = micros();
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
    Serial.println(inStandby ? "STANDBY" : "ACTIVE");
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
                Serial.println("PONG_FLIGHT_TX");
            } else if (serialCmdBuf == "INFO") {
                handleInfoCommand();
            } else if (serialCmdBuf == "DUMP") {
                handleDumpCommand();
            } else if (serialCmdBuf == "ERASE") {
                handleEraseCommand();
            } else if (serialCmdBuf == "STANDBY") {
                enterStandby();
                Serial.println("STANDBY_ON");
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
        radio.setPacketSentAction(onRadioTxDone);
        radioReady = true;
    }

    nextSampleUs = micros();
    lastMotionMs = millis();
}

void loop() {
    // Always service USB Serial commands promptly
    processSerialCommands();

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

        // Send 1 low-power (10 dBm) beacon every 5s so Ground Control stays aware of VBAT
        if (radioReady && (nowMs - lastBeaconMs >= STANDBY_BEACON_MS)) {
            lastBeaconMs = nowMs;
            float vbat = readVbat();
            TelemetryPacket pkt{};
            pkt.sync0        = TELEM_SYNC_0;
            pkt.sync1        = TELEM_SYNC_1;
            pkt.packet_id    = packetCounter++;
            pkt.timestamp_ms = nowMs;
            pkt.ax = ax; pkt.ay = ay; pkt.az = az;
            pkt.gx = gx; pkt.gy = gy; pkt.gz = gz;
            pkt.vbat = vbat;
            pkt.crc16 = computeCrc16(
                reinterpret_cast<const uint8_t*>(&pkt),
                sizeof(TelemetryPacket) - sizeof(uint16_t)
            );
            radio.setOutputPower(10);
            txFinishedFlag = false;
            radio.transmit(reinterpret_cast<uint8_t*>(&pkt), sizeof(TelemetryPacket));
            txFinishedFlag = true;
            radio.sleep();
        }

        delay(100); // FreeRTOS tickless idle sleep on nRF52840
        return;
    }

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

        // Track motion for auto-standby
        float aMag = sqrtf(ax * ax + ay * ay + az * az);
        float gMag = sqrtf(gx * gx + gy * gy + gz * gz);
        if (fabsf(aMag - 1.0f) >= 0.15f || gMag >= 5.0f) {
            lastMotionMs = tsMs;
        } else if (autoStandbyEnabled && (tsMs - lastMotionMs >= STANDBY_IDLE_TIMEOUT_MS)) {
            enterStandby();
            return;
        }

        // 1. Log every 100 Hz sample to buffered QSPI flash
        FlashRecord rec{tsMs, ax, ay, az, gx, gy, gz, vbat};
        appendFlashRecord(rec);

        // 2. Downsample to 20 Hz for non-blocking LoRa telemetry
        loraDivCounter++;
        if (loraDivCounter >= LORA_TX_DIVIDER) {
            loraDivCounter = 0;

            if (radioReady && txFinishedFlag) {
                TelemetryPacket pkt{};
                pkt.sync0        = TELEM_SYNC_0;
                pkt.sync1        = TELEM_SYNC_1;
                pkt.packet_id    = packetCounter++;
                pkt.timestamp_ms = tsMs;
                pkt.ax           = ax;
                pkt.ay           = ay;
                pkt.az           = az;
                pkt.gx           = gx;
                pkt.gy           = gy;
                pkt.gz           = gz;
                pkt.vbat         = vbat;
                pkt.crc16        = computeCrc16(
                    reinterpret_cast<const uint8_t*>(&pkt),
                    sizeof(TelemetryPacket) - sizeof(uint16_t)
                );

                txFinishedFlag = false;
                int16_t txState = radio.startTransmit(reinterpret_cast<uint8_t*>(&pkt), sizeof(TelemetryPacket));
                if (txState != RADIOLIB_ERR_NONE) {
                    txFinishedFlag = true;
                }
            }
        }
    }
}
