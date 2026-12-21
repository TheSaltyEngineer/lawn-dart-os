#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  echo "Usage: ./scripts/flash.sh [tx|rx|gs1|gs2|gs3|gs4] [--port /dev/cu.usbmodem...] [--name <NAME>]"
  echo "  tx   - Build and flash the Rocket Flight Computer (Flight-TX)"
  echo "  rx   - Build and flash a Ground Station Receiver (default: GS-1)"
  echo "  gs1  - Build and flash Ground Station GS-1"
  echo "  gs2  - Build and flash Ground Station GS-2"
  echo "  gs3  - Build and flash Ground Station GS-3"
  echo "  gs4  - Build and flash Ground Station GS-4"
  echo "  --port <DEV>   Specify serial port (allows flashing with multiple boards plugged in)"
  echo "  --name <NAME>  Override USB product / BLE / station name (e.g. GS-5 or Flight-TX)"
  exit 1
}

TARGET=""
PORT=""
CUSTOM_NAME=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      PORT="${2:-}"
      [[ -z "$PORT" ]] && usage
      shift 2
      ;;
    --name)
      CUSTOM_NAME="${2:-}"
      [[ -z "$CUSTOM_NAME" ]] && usage
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      if [[ -z "$TARGET" ]]; then
        TARGET="$1"
        shift
      else
        usage
      fi
      ;;
  esac
done

if [[ -z "$TARGET" ]]; then
  echo "Select firmware to flash:"
  echo "  1) Flight Computer (Flight-TX)"
  echo "  2) Ground Station GS-1"
  echo "  3) Ground Station GS-2"
  echo "  4) Ground Station GS-3"
  echo "  5) Ground Station GS-4"
  read -r -p "Enter 1-5: " CHOICE
  case "$CHOICE" in
    1) TARGET="tx" ;;
    2) TARGET="gs1" ;;
    3) TARGET="gs2" ;;
    4) TARGET="gs3" ;;
    5) TARGET="gs4" ;;
    *) usage ;;
  esac
fi

PIO_ENV=""
case "$TARGET" in
  tx)  FW_DIR="$ROOT_DIR/firmware/flight_tx"; LABEL="Flight Computer (Flight-TX)" ;;
  rx)  FW_DIR="$ROOT_DIR/firmware/ground_rx"; LABEL="Ground Station Receiver (GS-1)"; PIO_ENV="gs1" ;;
  gs1) FW_DIR="$ROOT_DIR/firmware/ground_rx"; LABEL="Ground Station GS-1"; PIO_ENV="gs1" ;;
  gs2) FW_DIR="$ROOT_DIR/firmware/ground_rx"; LABEL="Ground Station GS-2"; PIO_ENV="gs2" ;;
  gs3) FW_DIR="$ROOT_DIR/firmware/ground_rx"; LABEL="Ground Station GS-3"; PIO_ENV="gs3" ;;
  gs4) FW_DIR="$ROOT_DIR/firmware/ground_rx"; LABEL="Ground Station GS-4"; PIO_ENV="gs4" ;;
  *) usage ;;
esac

if [[ -n "$CUSTOM_NAME" ]]; then
  export LAWNDART_DEVICE_NAME="$CUSTOM_NAME"
  LABEL="$LABEL [name=$CUSTOM_NAME]"
fi

if ! command -v pio >/dev/null 2>&1; then
  echo "Error: PlatformIO CLI ('pio') not found. Install with: brew install platformio"
  exit 1
fi

if [[ -z "$PORT" ]]; then
  PORTS=(/dev/cu.usbmodem*)
  if [[ ! -e "${PORTS[0]}" ]]; then
    echo "No XIAO board detected on /dev/cu.usbmodem*."
    echo "Plug in the $LABEL board (double-tap Reset if needed) or pass --port."
    exit 1
  fi
  if [[ ${#PORTS[@]} -gt 1 ]]; then
    echo "Multiple USB modem ports detected: ${PORTS[*]}"
    echo "Unplug the other board(s) or pass --port /dev/cu.usbmodemXXXX."
    exit 1
  fi
  PORT="${PORTS[0]}"
fi

echo "==> Flashing $LABEL to $PORT..."
cd "$FW_DIR"
if [[ -n "$PIO_ENV" ]]; then
  pio run -e "$PIO_ENV" -t upload --upload-port "$PORT"
else
  pio run -t upload --upload-port "$PORT"
fi
echo "==> Done! $LABEL flashed successfully."
