<p align="center">
  <img src="images/app_icon.png" alt="Lawn Dart OS Icon" width="220" />
</p>

# Lawn Dart OS

**Lawn Dart OS** is a complete rocket flight computer, 902–928 MHz adaptive frequency-hopping (AFH) LoRa ground receiver, and mission-control web dashboard built for the **Seeed XIAO nRF52840 Sense** + **Wio-SX1262**.

- **Flight Computer (`firmware/flight_tx`)**: Samples the onboard LSM6DS3 6-axis IMU + LiPo battery voltage at **100 Hz**, logs every sample to the onboard **2 MB QSPI flash**, and streams live telemetry at **~14.3 Hz (`70 ms` slot)** over **16-channel AFH LoRa** (`903.0–925.5 MHz`, stride-7 hop sequence, automatic `-88 dBm` blacklisting / `-95 dBm` recovery). Includes **Post-Landing Long-Range Recovery Mode** (`SF10 / 125 kHz / 22 dBm`), **Bidirectional Pad/Standby/Recovery Command Windows** (zero in-flight RX overhead), automatic low-power **Standby Mode**, and a 3-sample median spike filter.
- **Ground Station Receiver (`firmware/ground_rx`)**: Passively tracks the 16-channel AFH hop sequence and automatically probes `SF10 / 125 kHz` Recovery beacons, validates sync bytes + CRC-16, streams RSSI/SNR/channel/mode as NDJSON over USB Serial & BLE UART, and relays uplink commands (best recovery channel selection, remote flash info/erase, and wireless LoRa flash dump) during rocket command windows.
- **Mission Control (`ground_station/`)**: FastAPI + React/Vite/Tailwind/uPlot dashboard with auto-discovery, **LIVE TELEMETRY** (30s sliding-window IMU charts, Peak-G hold, drift-free 6-DOF quaternion AHRS attitude indicator), **FLASH & LOGS** (100 Hz USB flash dump & CSV viewer), and **DEVELOPER** (16-channel AFH spectrum analyzer, live hop waterfall, bidirectional LoRa controls, and dual-RX Antenna A/B benchmark). Also ships with a self-contained macOS `.app` / `.dmg` packager.

---

## Hardware Required

| Qty | Component | Notes |
| --- | --- | --- |
| 2 | **Seeed Studio XIAO nRF52840 Sense** | 1× Flight Computer (`flight_tx`), 1× Ground Receiver (`ground_rx`) |
| 2 | **Seeed Wio-SX1262 for XIAO** | 915 MHz LoRa add-on (stacks directly onto the XIAO header) |
| 1 | **1S LiPo Battery** (3.7V) | Powers the Flight Computer in flight |
| 2 | **USB-C Data Cables** | For flashing and connecting to your Mac/PC |

### Wio-SX1262 XIAO Header Pinout

Both `flight_tx` and `ground_rx` use the standard Wio-SX1262 XIAO header mapping, keeping the standard SPI bus (`D8`–`D10`) completely isolated from the nRF52840's dedicated QSPI flash peripheral:

| Signal | XIAO Pin |
| --- | --- |
| `LORA_SCK` | `D8` |
| `LORA_MISO` | `D9` |
| `LORA_MOSI` | `D10` |
| `LORA_NSS` | `D4` |
| `LORA_DIO1` | `D1` |
| `LORA_NRST` | `D2` |
| `LORA_BUSY` | `D3` |
| `LORA_RF_SW` | `D5` |

> **Hardware Revision Note:** If your Wio-SX1262 board uses SX1262 `DIO2` instead of `D5` for the antenna RF switch, set `#define USE_EXTERNAL_RF_SWITCH 0` at the top of `firmware/flight_tx/src/main.cpp` and `firmware/ground_rx/src/main.cpp`.

---

## Quick Install via Homebrew (macOS)

Install the prebuilt **Lawn Dart OS** desktop app directly into `/Applications` (automatically installs `python@3.14` if needed):

```bash
brew tap TheSaltyEngineer/lawn-dart-os https://github.com/TheSaltyEngineer/lawn-dart-os.git
brew install --cask --no-quarantine TheSaltyEngineer/lawn-dart-os/lawn-dart-os
```

*(Passed `--no-quarantine` because the bundle is ad-hoc signed rather than Apple Developer notarized.)*

---

## Step-by-Step Setup (macOS)

### Step 1: Install Prerequisites

Install [Homebrew](https://brew.sh) if you don't have it, then install Python, Node.js, and PlatformIO CLI:

```bash
brew install python@3.14 node platformio
```

### Step 2: Download the Repository

```bash
git clone https://github.com/TheSaltyEngineer/lawn-dart-os.git
cd lawn-dart-os
```

### Step 3: Flash the Two XIAO Boards

Flash **one board at a time** so PlatformIO uploads to the correct USB port. You can use the helper script `./scripts/flash.sh` (which checks that only one XIAO is plugged in) or run `pio run -t upload` manually:

```bash
# 1. Plug in ONLY the Flight Computer XIAO, then run:
./scripts/flash.sh tx

# 2. Unplug it, plug in ONLY the Ground Receiver XIAO, then run:
./scripts/flash.sh rx
```

<details>
<summary>Manual PlatformIO commands</summary>

```bash
# Flight Computer (flight_tx)
cd firmware/flight_tx && pio run -t upload && cd ../..

# Ground Station Receiver (ground_rx)
cd firmware/ground_rx && pio run -t upload && cd ../..
```

</details>

> **Tip:** If a board doesn't enter upload mode automatically, **double-tap** the tiny Reset button next to the USB-C port to put it in DFU bootloader mode, then re-run `pio run -t upload`.

### Step 4: Install Backend & Frontend Dependencies

Run the one-time setup script from the repository root:

```bash
./scripts/setup.sh
```

### Step 5: Launch Lawn Dart OS

1. Plug your **Ground Receiver** XIAO into your Mac via USB-C.
2. Power your **Flight Computer** XIAO (via LiPo battery or USB-C).
3. Start the backend and frontend with one command:
   ```bash
   ./scripts/start.sh
   ```
4. Your browser will open **http://localhost:5173** automatically.

*(Press `Ctrl+C` in the terminal to stop both servers.)*

---

## Using Mission Control

### Status LED Guide

| Board | LED Pattern | Meaning |
| --- | --- | --- |
| **Flight TX (Rocket)** | Dim green pulse (50% power) every **3 s** | Active mode — 100 Hz QSPI logging + ~14.3 Hz 16-ch AFH LoRa TX |
| **Flight TX (Rocket)** | Very dim green pulse every **5 s** | **Standby mode** (after 60 s motionless pre-launch) — 10 dBm beacon every 5 s |
| **Flight TX (Rocket)** | Ultra-dim green flash during beacon | **Recovery mode** (auto after `>= 3 g` launch + 20 s stillness) — IMU off, QSPI stopped, 22 dBm `SF10/125 kHz` beacon every 5 s (12 s below `3.5 V`) |
| **Ground RX** | **Green double-blink** at 1 Hz | Receiving valid CRC-16 LoRa packets (AFH, Standby, or Recovery) |
| **Ground RX** | **Red blink** at 1 Hz | No valid packets within link timeout |

### Features & Controls

- **16-Channel Adaptive Frequency Hopping (AFH)**: Uses 16 non-overlapping `250 kHz` channels across `903.0–925.5 MHz` (`1.5 MHz` spacing, stride-7 jumps of `10.5` or `13.5 MHz` per hop). Scans ambient noise between hops, blacklists noisy channels (`>= -88 dBm`), keeps at least 4 active, and reprobes blacklisted channels automatically (`<= -95 dBm` to recover).
- **Post-Landing Long-Range Recovery Mode**: Detects launch (`>= 3.0 g` sustained for `100 ms`), locks out pad standby, and after `20 s` motionless post-launch flushes & stops QSPI logging, powers down the LSM6DS3 IMU, and dedicates battery power to full-power **`22 dBm` `SF10 / 125 kHz`** recovery beacons (~+11 dB extra link budget). Throttles from `5 s` to `12 s` below `3.50 V`. GPS-ready `RecoveryPacket` caches the last valid coordinates.
- **Bidirectional LoRa Control (Zero In-Flight Overhead)**: During idle pad windows (every 16 hops when stationary), Standby beacons, and Recovery beacons, `flight_tx` opens a brief RX window so `ground_rx` can send:
  - **Best Recovery Channel Uplink**: Set any channel `0–15` (or one-click **USE STRONGEST**) as the preferred recovery channel.
  - **Remote QSPI Flash Info & Erase**: Check record count or erase remotely (safety-locked while in-flight, requires magic byte `0xA5`, uses fast 4 KB sector erase for small logs or chip erase when full).
  - **Wireless LoRa Flash Dump**: Download 100 Hz flight logs wirelessly over `SF7 / 250 kHz` using Stop-and-Wait ARQ (`6` records / chunk) straight to `ground_station/backend/logs/flight_lora_*.csv`.
- **Auto-Discovery**: Lawn Dart OS scans `/dev/cu.usbmodem*` and automatically identifies `PONG_GROUND_RX` (live telemetry) and `PONG_FLIGHT_TX` (direct USB flash recovery), plus falls back to BLE UART (`LawnDart-RX`) when USB RX is unplugged.
- **Standby Override (`AUTO 60s` | `KEEP ON` | `STANDBY`)**: When the Flight TX is connected via USB, use the top-bar toggle to force it to stay active (`KEEP ON`) or enter `STANDBY`. Any launch/motion (`>= 0.35 g` delta or `>= 12 °/s`) automatically wakes it from standby.
- **Mission Control Tabs**:
  - **LIVE TELEMETRY**: Dual-RX RF health, 6-DOF quaternion AHRS attitude indicator, 30s sliding-window acceleration/G-force (Peak-G hold), and gyro charts.
  - **FLASH & LOGS**: Plug in Flight TX via USB-C to inspect 2 MB QSPI flash usage, download full 100 Hz CSV logs (`flight_full_*.csv`), view saved logs, and erase flash.
  - **DEVELOPER**: 16-channel AFH spectrum strength analyzer, live hop trajectory waterfall, per-channel metrics & hop log tables, Bidirectional LoRa Control panel, RX/TX USB diagnostics, and the **Dual Ground Station Antenna A/B Benchmark**.

### Build a Standalone macOS `.dmg`

To package Lawn Dart OS as a self-contained single-server macOS app bundle (FastAPI serves both the built React UI and API/WebSocket on `http://127.0.0.1:8000` via an on-demand `launchd` user agent) and compressed drag-to-Applications installer:

```bash
./scripts/build_dmg.sh
```

Output: `dist/Lawn-Dart-OS.dmg`

---

## Project Structure

```text
├── Casks/
│   └── lawn-dart-os.rb         # Homebrew Cask for one-command macOS install
├── firmware/
│   ├── common/
│   │   └── afh_protocol.h      # Shared 16-ch AFH, Recovery, Command/ACK & Dump protocol
│   ├── flight_tx/              # Rocket flight computer (100 Hz QSPI + AFH + Recovery TX)
│   └── ground_rx/              # Ground receiver (AFH/Recovery follower + LoRa uplink + BLE)
├── ground_station/
│   ├── backend/                # FastAPI + pyserial + BLE + WebSocket + static UI server
│   │   ├── app/
│   │   └── logs/               # Saved session_*.csv, flight_full_*.csv, flight_lora_*.csv
│   └── frontend/               # React + Vite + Tailwind + uPlot Mission Control UI
├── images/
│   ├── AppIcon.icns            # macOS app bundle icon
│   └── app_icon.png            # README app icon
├── scripts/
│   ├── build_dmg.sh            # Self-contained macOS .app + .dmg packager
│   ├── flash.sh                # Single-board PlatformIO upload helper
│   ├── setup.sh                # One-command Python + Node.js setup
│   └── start.sh                # Dev backend + frontend launcher
├── LICENSE                     # MIT License
└── README.md
```

---

## Troubleshooting

- **Port not detected on macOS**: Click the refresh icon next to the `RX:` dropdown in the top bar, or ensure you are using a **data-capable** USB-C cable (not charge-only).
- **Upload grabs the wrong board**: Always unplug one XIAO before running `pio run -t upload`, or specify `--upload-port /dev/cu.usbmodemXXXX`.
- **Both boards show `NOT PLUGGED` after launch**: Make sure the backend is running on `http://127.0.0.1:8000` (`./scripts/start.sh`).
