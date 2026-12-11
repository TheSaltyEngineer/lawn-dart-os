#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  echo "Usage: ./scripts/flash.sh [tx|rx]"
  echo "  tx  - Build and flash the Rocket Flight Computer (firmware/flight_tx)"
  echo "  rx  - Build and flash the Ground Station Receiver (firmware/ground_rx)"
  exit 1
}

TARGET="${1:-}"
if [[ -z "$TARGET" ]]; then
  echo "Select firmware to flash:"
  echo "  1) Flight Computer (flight_tx)"
  echo "  2) Ground Station Receiver (ground_rx)"
  read -r -p "Enter 1 or 2: " CHOICE
  case "$CHOICE" in
    1) TARGET="tx" ;;
    2) TARGET="rx" ;;
    *) usage ;;
  esac
fi

case "$TARGET" in
  tx) FW_DIR="$ROOT_DIR/firmware/flight_tx"; LABEL="Flight Computer (flight_tx)" ;;
  rx) FW_DIR="$ROOT_DIR/firmware/ground_rx"; LABEL="Ground Station Receiver (ground_rx)" ;;
  *) usage ;;
esac

if ! command -v pio >/dev/null 2>&1; then
  echo "Error: PlatformIO CLI ('pio') not found. Install with: brew install platformio"
  exit 1
fi

PORTS=(/dev/cu.usbmodem*)
if [[ ! -e "${PORTS[0]}" ]]; then
  echo "No XIAO board detected on /dev/cu.usbmodem*."
  echo "Plug in ONLY the $LABEL board (double-tap Reset if needed) and try again."
  exit 1
fi

if [[ ${#PORTS[@]} -gt 1 ]]; then
  echo "Multiple USB modem ports detected: ${PORTS[*]}"
  echo "Please unplug the other board so only the $LABEL board is connected."
  exit 1
fi

echo "==> Flashing $LABEL to ${PORTS[0]}..."
cd "$FW_DIR"
pio run -t upload --upload-port "${PORTS[0]}"
echo "==> Done! $LABEL flashed successfully."
