#pragma once

#include <stddef.h>
#include <stdint.h>

// ============================================================================
// Adaptive Frequency Hopping (AFH) Protocol — Shared TX / RX Definition
// ============================================================================
// US 902–928 MHz ISM band: 16 non-overlapping 250 kHz channels, 1.5 MHz spacing.
// Hop sequence is a stride-7 permutation starting at Ch 8 (915.0 MHz anchor),
// so every consecutive hop (including wrap-around) jumps 10.5 or 13.5 MHz.

constexpr uint8_t  AFH_NUM_CHANNELS        = 16;
constexpr uint16_t AFH_ALL_CHANNELS_MASK   = 0xFFFFu;
constexpr uint8_t  AFH_MIN_ACTIVE_CHANNELS = 4;

constexpr float AFH_CHANNELS_MHZ[AFH_NUM_CHANNELS] = {
    903.0f, 904.5f, 906.0f, 907.5f,
    909.0f, 910.5f, 912.0f, 913.5f,
    915.0f, 916.5f, 918.0f, 919.5f,
    921.0f, 922.5f, 924.0f, 925.5f
};

constexpr uint8_t AFH_HOP_SEQUENCE[AFH_NUM_CHANNELS] = {
    8, 15, 6, 13, 4, 11, 2, 9, 0, 7, 14, 5, 12, 3, 10, 1
};

// ============================================================================
// Timing & Adaptive Quality Thresholds (500 kHz Active PHY, 25 Hz / 40 ms Slot)
// ============================================================================
constexpr uint32_t AFH_SLOT_US               = 40000UL;  // 25.0 Hz active slot (44B @ SF7/500k = 23.1 ms ToA)
constexpr uint32_t AFH_MISS_GRACE_US         = 6000UL;   // Wait past expected RX done
constexpr uint32_t AFH_HEADER_EXTRA_GRACE_US = 8000UL;   // Extra wait if HEADER_VALID set
constexpr uint8_t  AFH_LOCK_MISS_LIMIT       = 16;       // 640 ms -> drop to RX_SEARCH
constexpr uint32_t AFH_SEARCH_DWELL_MS       = 850UL;    // > 16 * 40 ms (640 ms) full hop cycle
constexpr uint32_t AFH_ANCHOR_DWELL_MS       = 5500UL;   // > 5000 ms standby beacon period
constexpr uint32_t AFH_RECOVERY_GUARD_MS     = 15000UL;  // Delay 6.5s SF10 Recovery hunt until 15s post-AFH

constexpr float    AFH_NOISE_BLACKLIST_DBM     = -88.0f; // Fallback blacklist threshold
constexpr float    AFH_NOISE_RECOVER_DBM       = -95.0f; // Fallback recovery threshold (7 dB hysteresis)
constexpr float    AFH_ADAPTIVE_MARGIN_DB      = 14.0f;  // Band median + 14 dB adaptive threshold
constexpr float    AFH_NOISE_BLACKLIST_MIN_DBM = -92.0f; // Clamp floor for adaptive threshold
constexpr float    AFH_NOISE_BLACKLIST_MAX_DBM = -75.0f; // Clamp ceiling for adaptive threshold
constexpr float    AFH_NOISE_HYSTERESIS_DB     = 7.0f;   // Recovery hysteresis below blacklist
constexpr uint8_t  AFH_BAD_STREAK_LIMIT        = 3;      // Require 3 bad median scans before blacklisting
constexpr uint8_t  AFH_GOOD_STREAK_LIMIT       = 3;
constexpr uint16_t AFH_REPROBE_INTERVAL_HOPS   = 20;

constexpr uint32_t AFH_RSSI_SETTLE_US        = 1000UL;
constexpr uint32_t AFH_RSSI_SAMPLE_GAP_US    = 300UL;
constexpr uint8_t  AFH_RSSI_SAMPLE_COUNT     = 5;

// ============================================================================
// Bidirectional Pad / Standby / Recovery Command Window Timing
// ============================================================================
constexpr uint32_t AFH_CMD_WINDOW_DEADLINE_MS = 65UL;    // Hard deadline from txStartMs (15ms before 80ms slot)
constexpr uint32_t AFH_CMD_WINDOW_PAD_MS      = 40UL;    // Reference listen window (SF7/500k)
constexpr uint32_t AFH_CMD_WINDOW_REC_MS      = 350UL;   // RX listen window after Recovery beacon
constexpr uint32_t AFH_CMD_TURNAROUND_PAD_MS  = 8UL;     // Ground delay before uplink TX (SF7/500k)
constexpr uint32_t AFH_CMD_TURNAROUND_REC_MS  = 20UL;    // Ground delay before uplink TX (SF10/125k)
constexpr uint8_t  AFH_CMD_WINDOW_INTERVAL    = 32;      // Open pad cmd window every 32 hops (~1.28s) when idle

constexpr uint8_t  LORA_DUMP_RECS_PER_CHUNK  = 6;        // 6 * 32 = 192 bytes payload
constexpr uint8_t  LORA_CMD_ERASE_MAGIC      = 0xA5;     // Safety magic required for remote erase

// ============================================================================
// Post-Landing Long-Range Recovery Mode Parameters
// ============================================================================
constexpr float    RECOVERY_LORA_BW_KHZ       = 125.0f;
constexpr uint8_t  RECOVERY_LORA_SF           = 10;
constexpr uint8_t  RECOVERY_LORA_CR           = 5;       // 4/5 coding rate
constexpr int8_t   RECOVERY_LORA_POWER_DBM    = 22;      // Full TX power for recovery
constexpr uint8_t  RECOVERY_DEFAULT_CH        = 8;       // 915.0 MHz default anchor

constexpr uint8_t  RECOVERY_NUM_CHANNELS      = 3;
constexpr float    RECOVERY_CHANNELS_MHZ[RECOVERY_NUM_CHANNELS] = {
    915.0f, 906.0f, 924.0f
};
constexpr uint8_t  RECOVERY_CHANNEL_IDS[RECOVERY_NUM_CHANNELS] = {
    8, 2, 14
};

constexpr float    LAUNCH_ACCEL_G             = 3.0f;    // Sustained >= 3g detects launch
constexpr uint8_t  LAUNCH_CONFIRM_SAMPLES     = 10;      // 100 ms at 100 Hz
constexpr float    LANDING_STILL_ACCEL_G      = 0.25f;   // ||a| - 1g| < 0.25g
constexpr float    LANDING_STILL_GYRO_DPS     = 8.0f;    // |gyro| < 8 dps
constexpr uint32_t LANDING_STILL_TIMEOUT_MS   = 20000UL; // 20s motionless post-launch -> Recovery

constexpr uint32_t RECOVERY_BEACON_NORMAL_MS  = 5000UL;  // 0.2 Hz at full battery
constexpr uint32_t RECOVERY_BEACON_LOWBAT_MS  = 12000UL; // Throttle below 3.5V for multi-day life
constexpr float    RECOVERY_LOWBAT_VOLTS      = 3.50f;
constexpr uint32_t RECOVERY_SEARCH_DWELL_MS   = 6500UL;  // > 5.22s recovery beacon period + airtime
constexpr uint32_t RECOVERY_LINK_TIMEOUT_MS   = 15000UL; // Keep green LED active between beacons

// ============================================================================
// Shared QSPI Flash Log Record (32 bytes packed -> 8 records/256-byte page)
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

// ============================================================================
// Packet Sync Headers
// ============================================================================
constexpr uint8_t TELEM_SYNC_0    = 0x4C; // 'L' for Lawn Dart
constexpr uint8_t TELEM_SYNC_1    = 0x02; // Active/Standby AFH telemetry
constexpr uint8_t RECOVERY_SYNC_1 = 0x03; // Long-range Recovery beacon
constexpr uint8_t CMD_SYNC_1      = 0x04; // Ground -> Rocket command uplink
constexpr uint8_t ACK_SYNC_1      = 0x05; // Rocket -> Ground command ACK
constexpr uint8_t DUMP_SYNC_1     = 0x06; // Rocket -> Ground flash dump chunk

// ============================================================================
// Telemetry Binary Packet (44 bytes packed -> ~23.1 ms ToA @ SF7/500k)
// Compact combined IMU + VBAT + GPS + 2-hop lookahead + staged mask epoch
// ============================================================================
constexpr uint8_t TX_FLAG_CMD_WINDOW     = 0x01; // Brief RX cmd window follows on curHop
constexpr uint8_t TX_FLAG_FLIGHT_ARMED   = 0x02; // Launch detected; erase/dump locked out
constexpr uint8_t TX_FLAG_FLASH_HAS_DATA = 0x04; // >= 1 logged record on flash

struct __attribute__((packed)) TelemetryPacket {
    uint8_t  sync0;         // 0x4C
    uint8_t  sync1;         // 0x02
    uint32_t packet_id;
    uint32_t timestamp_ms;
    int16_t  ax_mg;         // milli-g (±32.767 g)
    int16_t  ay_mg;
    int16_t  az_mg;
    int16_t  gx_d10;        // 0.1 dps (±3276.7 dps)
    int16_t  gy_d10;
    int16_t  gz_d10;
    uint16_t vbat_mv;       // millivolts (0..65.535 V)
    int32_t  lat_e7;        // latitude * 1e7
    int32_t  lon_e7;        // longitude * 1e7
    int32_t  alt_mm;        // altitude MSL in mm
    uint8_t  gps_info;      // bit 7: gps_valid, bits 6..0: sats (0..127)
    uint8_t  hop_info;      // High nibble: curHopIdx, Low nibble: nextHopIdx (equal = Standby)
    uint8_t  hop_lookahead; // High nibble: afterNextHopIdx, Low nibble: mask_epoch (0..15)
    uint16_t channel_mask;  // Bit c = 1 means AFH_CHANNELS_MHZ[c] is active
    uint8_t  tx_flags;      // bits 7..4: preferredRecoveryCh (0..15), bits 2..0: TX_FLAG_*
    uint16_t crc16;
};

static_assert(sizeof(TelemetryPacket) == 44, "TelemetryPacket must be 44 bytes");

inline int16_t afhPackAccelMg(float g) {
    float v = g * 1000.0f;
    if (v > 32767.0f) v = 32767.0f;
    if (v < -32767.0f) v = -32767.0f;
    return static_cast<int16_t>(v >= 0.0f ? (v + 0.5f) : (v - 0.5f));
}

inline int16_t afhPackGyroD10(float dps) {
    float v = dps * 10.0f;
    if (v > 32767.0f) v = 32767.0f;
    if (v < -32767.0f) v = -32767.0f;
    return static_cast<int16_t>(v >= 0.0f ? (v + 0.5f) : (v - 0.5f));
}

inline uint16_t afhPackVbatMv(float v) {
    float mv = v * 1000.0f;
    if (mv < 0.0f) mv = 0.0f;
    if (mv > 65535.0f) mv = 65535.0f;
    return static_cast<uint16_t>(mv + 0.5f);
}

inline uint8_t afhPackGpsInfo(bool valid, uint8_t sats) {
    uint8_t s = (sats > 127) ? 127 : sats;
    return static_cast<uint8_t>((valid ? 0x80u : 0x00u) | s);
}

inline bool afhUnpackGpsValid(uint8_t gpsInfo) {
    return (gpsInfo & 0x80u) != 0;
}

inline uint8_t afhUnpackGpsSats(uint8_t gpsInfo) {
    return static_cast<uint8_t>(gpsInfo & 0x7Fu);
}

inline uint8_t afhPackLookahead(uint8_t afterNextHopIdx, uint8_t epoch) {
    return static_cast<uint8_t>(((afterNextHopIdx & 0x0F) << 4) | (epoch & 0x0F));
}

inline uint8_t afhUnpackAfterNextHop(uint8_t lookahead) {
    return static_cast<uint8_t>((lookahead >> 4) & 0x0F);
}

inline uint8_t afhUnpackMaskEpoch(uint8_t lookahead) {
    return static_cast<uint8_t>(lookahead & 0x0F);
}

inline float afhMedian5(const float vals[5]) {
    float s[5] = { vals[0], vals[1], vals[2], vals[3], vals[4] };
    for (uint8_t i = 1; i < 5; ++i) {
        float key = s[i];
        int8_t j = static_cast<int8_t>(i) - 1;
        while (j >= 0 && s[j] > key) {
            s[j + 1] = s[j];
            j--;
        }
        s[j + 1] = key;
    }
    return s[2];
}

inline uint8_t afhPackTxFlags(bool cmdWin, bool armed, bool hasFlash, uint8_t recChId) {
    uint8_t f = static_cast<uint8_t>((recChId & 0x0F) << 4);
    if (cmdWin)   f |= TX_FLAG_CMD_WINDOW;
    if (armed)    f |= TX_FLAG_FLIGHT_ARMED;
    if (hasFlash) f |= TX_FLAG_FLASH_HAS_DATA;
    return f;
}

inline uint8_t afhUnpackRecCh(uint8_t txFlags) {
    return static_cast<uint8_t>((txFlags >> 4) & 0x0F);
}

// ============================================================================
// Post-Landing Recovery Beacon Packet (32 bytes packed -> ~289 ms @ SF10/125k)
// ============================================================================
constexpr uint8_t REC_FLAG_GPS_VALID  = 0x01;
constexpr uint8_t REC_FLAG_LOW_BAT    = 0x02;
constexpr uint8_t REC_FLAG_CMD_WINDOW = 0x04;

struct __attribute__((packed)) RecoveryPacket {
    uint8_t  sync0;         // 0x4C
    uint8_t  sync1;         // 0x03 (Long-Range Recovery Beacon)
    uint32_t packet_id;
    uint32_t timestamp_ms;
    int32_t  lat_e7;        // Frozen landing latitude * 1e7
    int32_t  lon_e7;        // Frozen landing longitude * 1e7
    int32_t  alt_mm;        // Frozen landing altitude MSL in mm
    uint8_t  gps_sats;      // Satellite count at frozen fix
    uint8_t  flags;         // bits 7..4: actual ch ID (0..15), bits 2..0: REC_FLAG_*
    uint16_t fix_age_s;     // Seconds since GPS fix was frozen (capped at 65535)
    float    vbat;          // Battery voltage (V)
    uint16_t crc16;
};

static_assert(sizeof(RecoveryPacket) == 32, "RecoveryPacket must be 32 bytes");

inline uint8_t recoveryPackFlags(bool gpsValid, bool lowBat, bool cmdWin, uint8_t chId) {
    uint8_t f = static_cast<uint8_t>((chId & 0x0F) << 4);
    if (gpsValid) f |= REC_FLAG_GPS_VALID;
    if (lowBat)   f |= REC_FLAG_LOW_BAT;
    if (cmdWin)   f |= REC_FLAG_CMD_WINDOW;
    return f;
}

inline uint8_t recoveryUnpackChId(uint8_t flags) {
    return static_cast<uint8_t>((flags >> 4) & 0x0F);
}

// ============================================================================
// Bidirectional Command / ACK / Dump Chunk Packets
// ============================================================================
enum LoraCommandType : uint8_t {
    LORA_CMD_NOP         = 0,
    LORA_CMD_SET_REC_CH  = 1,
    LORA_CMD_ERASE_FLASH = 2,
    LORA_CMD_DUMP_START  = 3,
    LORA_CMD_DUMP_ACK    = 4,
    LORA_CMD_FORCE_REC   = 5,
    LORA_CMD_GET_INFO    = 6,
    LORA_CMD_SET_GS_MASK = 7
};

enum LoraAckStatus : uint8_t {
    ACK_OK             = 0,
    ACK_ERR_IN_FLIGHT  = 1,
    ACK_ERR_BAD_ARG    = 2,
    ACK_ERR_NO_FLASH   = 3,
    ACK_BUSY_ERASING   = 4
};

struct __attribute__((packed)) CommandPacket {
    uint8_t  sync0;      // 0x4C
    uint8_t  sync1;      // 0x04
    uint8_t  cmd_id;     // Rolling ID for deduplication
    uint8_t  cmd_type;   // LoraCommandType
    uint8_t  arg0;       // chId (0..15) / magic (0xA5) / mode (0 or 1)
    uint8_t  reserved;
    uint32_t arg32;      // start_chunk or next_expected_chunk (0xFFFFFFFF = ABORT)
    uint16_t crc16;
};

static_assert(sizeof(CommandPacket) == 12, "CommandPacket must be 12 bytes");

struct __attribute__((packed)) AckPacket {
    uint8_t  sync0;         // 0x4C
    uint8_t  sync1;         // 0x05
    uint8_t  cmd_id;        // Echoed from CommandPacket
    uint8_t  cmd_type;      // Echoed from CommandPacket
    uint8_t  status;        // LoraAckStatus
    uint8_t  rec_ch;        // Active/preferred recovery channel ID (0..15)
    uint32_t flash_records; // Current logged record count
    uint32_t flash_used;    // Current used bytes
    uint16_t total_chunks;  // ceil(flash_records / LORA_DUMP_RECS_PER_CHUNK)
    uint16_t crc16;
};

static_assert(sizeof(AckPacket) == 18, "AckPacket must be 18 bytes");

struct __attribute__((packed)) DumpChunkPacket {
    uint8_t     sync0;       // 0x4C
    uint8_t     sync1;       // 0x06
    uint16_t    chunk_idx;   // 0-based chunk index
    uint16_t    total_chunks;
    uint8_t     rec_count;   // Valid entries in recs[] (1..LORA_DUMP_RECS_PER_CHUNK)
    uint8_t     flags;
    FlashRecord recs[LORA_DUMP_RECS_PER_CHUNK];
    uint16_t    crc16;
};

static_assert(sizeof(DumpChunkPacket) == 202, "DumpChunkPacket must be 202 bytes");

// ============================================================================
// Shared Pure Helpers
// ============================================================================
inline uint8_t afhHopToChannel(uint8_t hopIdx) {
    return AFH_HOP_SEQUENCE[hopIdx & 0x0F];
}

inline float afhHopFreqMhz(uint8_t hopIdx) {
    return AFH_CHANNELS_MHZ[afhHopToChannel(hopIdx)];
}

inline uint8_t afhPackHopInfo(uint8_t curHopIdx, uint8_t nextHopIdx) {
    return static_cast<uint8_t>(((curHopIdx & 0x0F) << 4) | (nextHopIdx & 0x0F));
}

inline uint8_t afhUnpackCurHop(uint8_t hopInfo) {
    return static_cast<uint8_t>((hopInfo >> 4) & 0x0F);
}

inline uint8_t afhUnpackNextHop(uint8_t hopInfo) {
    return static_cast<uint8_t>(hopInfo & 0x0F);
}

inline uint8_t afhCountActive(uint16_t mask) {
    uint8_t count = 0;
    for (uint8_t c = 0; c < AFH_NUM_CHANNELS; ++c) {
        if (mask & (1u << c)) {
            count++;
        }
    }
    return count;
}

inline bool afhIsHopActive(uint8_t hopIdx, uint16_t mask) {
    return (mask & (1u << afhHopToChannel(hopIdx))) != 0;
}

inline uint8_t afhFirstActiveHop(uint16_t mask) {
    for (uint8_t i = 0; i < AFH_NUM_CHANNELS; ++i) {
        if (afhIsHopActive(i, mask)) {
            return i;
        }
    }
    return 0;
}

inline uint8_t afhNextActiveHop(uint8_t curHopIdx, uint16_t mask) {
    for (uint8_t step = 1; step <= AFH_NUM_CHANNELS; ++step) {
        uint8_t candidate = static_cast<uint8_t>((curHopIdx + step) & 0x0F);
        if (afhIsHopActive(candidate, mask)) {
            return candidate;
        }
    }
    return static_cast<uint8_t>(curHopIdx & 0x0F);
}

// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF)
inline uint16_t computeCrc16(const uint8_t* data, size_t len) {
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
