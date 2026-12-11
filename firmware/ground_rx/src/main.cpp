#include <Arduino.h>
#include <SPI.h>
#include <RadioLib.h>
#include <bluefruit.h>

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
constexpr float   LORA_FREQ_MHZ   = 915.0f;
constexpr float   LORA_BW_KHZ     = 250.0f;
constexpr uint8_t LORA_SF         = 7;
constexpr uint8_t LORA_CR         = 5;
constexpr int8_t  LORA_POWER_DBM  = 22;
constexpr float   LORA_TCXO_VOLTS = 1.8f;

// ============================================================================
// Telemetry Binary Packet (40 bytes packed, must match flight_tx)
// ============================================================================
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
// Peripherals & Globals
// ============================================================================
SX1262 radio = new Module(LORA_NSS, LORA_DIO1, LORA_NRST, LORA_BUSY);
BLEUart bleuart;

volatile bool rxPacketFlag = false;
bool radioReady = false;
uint32_t lastValidRxMs = 0;
String serialCmdBuf;
String bleCmdBuf;

// ============================================================================
// Helpers: CRC-16/CCITT-FALSE
// ============================================================================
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
void onRadioRxDone() {
    rxPacketFlag = true;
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
            if (serialCmdBuf == "PING") {
                Serial.println("PONG_GROUND_RX");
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
            if (bleCmdBuf == "PING") {
                bleuart.println("PONG_GROUND_RX");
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
    Bluefruit.setName("LawnDart-RX");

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
        radio.setPacketReceivedAction(onRadioRxDone);
        if (radio.startReceive() == RADIOLIB_ERR_NONE) {
            radioReady = true;
        }
    }
}

void updateStatusLed() {
    uint32_t now = millis();
    uint32_t phase = now % 1000; // 1 Hz cycle
    bool linkActive = (lastValidRxMs != 0) && ((now - lastValidRxMs) <= 1000);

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

    if (!radioReady || !rxPacketFlag) {
        return;
    }

    rxPacketFlag = false;

    size_t len = radio.getPacketLength();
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

                // Emit newline-delimited JSON (NDJSON)
                char jsonBuf[256];
                snprintf(
                    jsonBuf,
                    sizeof(jsonBuf),
                    "{\"type\":\"telem\",\"pkt\":%lu,\"ts\":%lu,"
                    "\"ax\":%.4f,\"ay\":%.4f,\"az\":%.4f,"
                    "\"gx\":%.3f,\"gy\":%.3f,\"gz\":%.3f,"
                    "\"vbat\":%.3f,\"rssi\":%.1f,\"snr\":%.1f}",
                    static_cast<unsigned long>(pkt.packet_id),
                    static_cast<unsigned long>(pkt.timestamp_ms),
                    pkt.ax, pkt.ay, pkt.az,
                    pkt.gx, pkt.gy, pkt.gz,
                    pkt.vbat, rssi, snr
                );
                Serial.println(jsonBuf);
                if (Bluefruit.connected() && bleuart.notifyEnabled()) {
                    bleuart.println(jsonBuf);
                }
            }
        }
    } else if (len > 0) {
        // Drain unexpected packet lengths from radio FIFO
        uint8_t discard[256];
        size_t toRead = (len < sizeof(discard)) ? len : sizeof(discard);
        radio.readData(discard, toRead);
    }

    radio.startReceive();
}
