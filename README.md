<p align="center">
  <img src="ground_station/frontend/public/bliss-bg.jpg" alt="Lawn Dart OS Banner" width="680" />
</p>

# Lawn Dart OS

**Lawn Dart OS** is a complete rocket flight computer, 915 MHz LoRa ground receiver, and mission-control web dashboard built for the **Seeed XIAO nRF52840 Sense** + **Wio-SX1262**.

- **Flight Computer (`firmware/flight_tx`)**: Samples the onboard LSM6DS3 6-axis IMU + LiPo battery voltage at **100 Hz**, logs every sample to the onboard **2 MB QSPI flash**, and downsamples to **20 Hz** over **915 MHz LoRa**. Includes automatic low-power **Standby Mode** (with instant motion/launch wake) and a 3-sample median spike filter.
- **Ground Station Receiver (`firmware/ground_rx`)**: Listens on 915 MHz, validates sync bytes + CRC-16, and streams RSSI/SNR + telemetry as newline-delimited JSON (NDJSON) over USB Serial.
- **Mission Control (`ground_station/`)**: FastAPI + React/Vite/Tailwind/uPlot dashboard with auto-discovery, 30-second sliding-window IMU charts, Peak-G hold, drift-free 6-DOF quaternion AHRS attitude indicator, Standby Override toggle, and a 100 Hz post-flight QSPI flash dump & CSV viewer.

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
| **Flight TX (Rocket)** | Dim green pulse (50% power) every **3 s** | Active mode — 100 Hz QSPI logging + 20 Hz LoRa TX |
| **Flight TX (Rocket)** | Very dim green pulse every **5 s** | **Standby mode** (after 60 s motionless) — 10 dBm beacon every 5 s |
| **Ground RX** | **Green double-blink** at 1 Hz | Receiving valid CRC-16 LoRa packets |
| **Ground RX** | **Red blink** at 1 Hz | No packets received in the last 1 second |

### Features & Controls

- **Auto-Discovery**: Lawn Dart OS scans `/dev/cu.usbmodem*` and automatically identifies `PONG_GROUND_RX` (live telemetry) and `PONG_FLIGHT_TX` (direct USB flash recovery).
- **Standby Override (`AUTO 60s` | `KEEP ON` | `STANDBY`)**: When the Flight TX is connected via USB, use the top-bar toggle to force it to stay active (`KEEP ON`) or enter `STANDBY`. Any launch/motion (`>= 0.35 g` delta or `>= 12 °/s`) automatically wakes it from standby.
- **Post-Flight 100 Hz Flash Recovery**: Plug the Flight TX into your Mac via USB-C and open the **FLASH & LOGS** tab to:
  1. Check 2 MB QSPI flash usage and 100 Hz record count.
  2. Click **Download 100Hz Flight Log (CSV)** to stream the full 100 Hz dataset to `ground_station/backend/logs/flight_full_*.csv` and inspect it in the built-in log viewer.
  3. Click **Erase Flight Flash** (with confirmation modal) before your next launch.

---

## Project Structure

```text
├── firmware/
│   ├── flight_tx/              # Rocket flight computer (100 Hz QSPI + 20 Hz LoRa TX)
│   └── ground_rx/              # Ground station receiver (915 MHz LoRa -> USB NDJSON)
├── ground_station/
│   ├── backend/                # FastAPI + pyserial + WebSocket server + CSV logger
│   │   ├── app/
│   │   └── logs/               # Saved session_*.csv and flight_full_*.csv logs
│   └── frontend/               # React + Vite + Tailwind + uPlot Mission Control UI
├── images/
│   └── app_logo.jpeg           # Project logo
├── scripts/
│   ├── setup.sh                # One-command Python + Node.js setup
│   └── start.sh                # One-command backend + frontend launcher
├── LICENSE                     # MIT License
└── README.md
```

---

## Troubleshooting

- **Port not detected on macOS**: Click the refresh icon next to the `RX:` dropdown in the top bar, or ensure you are using a **data-capable** USB-C cable (not charge-only).
- **Upload grabs the wrong board**: Always unplug one XIAO before running `pio run -t upload`, or specify `--upload-port /dev/cu.usbmodemXXXX`.
- **Both boards show `NOT PLUGGED` after launch**: Make sure the backend is running on `http://127.0.0.1:8000` (`./scripts/start.sh`).
