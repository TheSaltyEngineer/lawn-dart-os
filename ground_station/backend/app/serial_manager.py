import asyncio
import csv
import glob
import json
import os
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Optional, Set

import serial
import serial.tools.list_ports
from bleak import BleakClient, BleakScanner
from fastapi import WebSocket

from .models import (
    FlashInfoResponse,
    PortInfo,
    StatusResponse,
    TelemetryFrame,
    TxAfhResponse,
)

BAUD_RATE = 921600
LOGS_DIR = Path(
    os.environ.get("LAWNDART_LOGS_DIR")
    or (Path(__file__).resolve().parent.parent / "logs")
)

NUS_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
NUS_TX_CHAR_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"
BLE_DEVICE_NAME = "LawnDart-RX"


class SerialManager:
    def __init__(self) -> None:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)

        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._clients: Set[WebSocket] = set()
        self._clients_lock = threading.Lock()

        self._rx_port: Optional[str] = None
        self._rx2_port: Optional[str] = None
        self._tx_port: Optional[str] = None
        self._rx_manual: bool = False
        self._rx2_manual: bool = False
        self._tx_manual: bool = False

        self._rx_serial: Optional[serial.Serial] = None
        self._rx_thread: Optional[threading.Thread] = None
        self._rx_stop = threading.Event()

        self._rx2_serial: Optional[serial.Serial] = None
        self._rx2_thread: Optional[threading.Thread] = None
        self._rx2_stop = threading.Event()

        self._ble_client: Optional[BleakClient] = None
        self._ble_connected: bool = False
        self._ble_device_label: Optional[str] = None
        self._ble_rx_buf: str = ""
        self._ble_connecting: bool = False

        self._tx_lock = threading.Lock()
        self._rx_write_lock = threading.Lock()
        self._rx_reply_event = threading.Event()
        self._rx_last_reply: Optional[str] = None
        self._lora_ack_event = threading.Event()
        self._lora_last_ack: Optional[dict[str, Any]] = None
        self._lora_dump_csv_path: Optional[Path] = None
        self._lora_dump_csv_file: Optional[Any] = None
        self._lora_dump_csv_writer: Optional[Any] = None
        self._lora_dump_records: int = 0
        self._scan_lock = threading.Lock()
        self._available_ports: list[PortInfo] = []

        self._running = False
        self._scan_task: Optional[asyncio.Task] = None

        self._session_csv_path: Optional[Path] = None
        self._session_csv_file: Optional[Any] = None
        self._session_csv_writer: Optional[Any] = None

        self._packet_count = 0
        self._packet_loss = 0
        self._last_pkt_id: Optional[int] = None

        self._rx2_csv_path: Optional[Path] = None
        self._rx2_csv_file: Optional[Any] = None
        self._rx2_csv_writer: Optional[Any] = None
        self._rx2_packet_count = 0
        self._rx2_packet_loss = 0
        self._rx2_last_pkt_id: Optional[int] = None

    def set_event_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    async def start(self) -> None:
        self._running = True
        self._loop = asyncio.get_running_loop()
        await asyncio.to_thread(self.scan_ports)
        self._scan_task = asyncio.create_task(self._auto_discovery_loop())

    async def stop(self) -> None:
        self._running = False
        if self._scan_task:
            self._scan_task.cancel()
            try:
                await self._scan_task
            except asyncio.CancelledError:
                pass
        self._stop_rx_reader()
        self._stop_rx2_reader()
        await self._disconnect_ble()
        self._close_session_csv()
        self._close_rx2_csv()

    async def register_ws(self, ws: WebSocket) -> None:
        await ws.accept()
        with self._clients_lock:
            self._clients.add(ws)
        await ws.send_text(
            json.dumps({"type": "status", "data": self.get_status().model_dump()})
        )

    def unregister_ws(self, ws: WebSocket) -> None:
        with self._clients_lock:
            self._clients.discard(ws)

    def _broadcast_json(self, payload: dict[str, Any]) -> None:
        if not self._loop or self._loop.is_closed():
            return
        message = json.dumps(payload)
        asyncio.run_coroutine_threadsafe(self._send_all(message), self._loop)

    async def _send_all(self, message: str) -> None:
        with self._clients_lock:
            targets = list(self._clients)
        if not targets:
            return
        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_text(message)
            except Exception:
                dead.append(ws)
        if dead:
            with self._clients_lock:
                for ws in dead:
                    self._clients.discard(ws)

    async def _auto_discovery_loop(self) -> None:
        while self._running:
            try:
                await asyncio.to_thread(self.scan_ports)
                if (
                    not (self._rx_serial and self._rx_serial.is_open)
                    and not self._ble_connected
                    and not self._ble_connecting
                ):
                    await self._try_connect_ble()
            except Exception:
                pass
            await asyncio.sleep(2.5)

    async def _try_connect_ble(self) -> None:
        self._ble_connecting = True
        try:
            devices = await BleakScanner.discover(timeout=2.0, return_adv=True)
            target = None
            for dev, adv in devices.values():
                name = dev.name or adv.local_name or ""
                uuids = [u.lower() for u in (adv.service_uuids or [])]
                if BLE_DEVICE_NAME.lower() in name.lower() or NUS_SERVICE_UUID in uuids:
                    target = dev
                    break

            if target is None:
                return

            client = BleakClient(
                target,
                disconnected_callback=self._on_ble_disconnected,
            )
            await client.connect(timeout=6.0)
            if not client.is_connected:
                return

            # If USB RX connected while BLE was connecting, prefer USB
            if self._rx_serial and self._rx_serial.is_open:
                await client.disconnect()
                return

            self._ble_client = client
            self._ble_connected = True
            self._ble_device_label = f"BLE: {target.name or BLE_DEVICE_NAME}"
            self._ble_rx_buf = ""
            self._packet_count = 0
            self._packet_loss = 0
            self._last_pkt_id = None
            self._open_session_csv()

            await client.start_notify(NUS_TX_CHAR_UUID, self._on_ble_notify)
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
        except Exception:
            await self._disconnect_ble()
        finally:
            self._ble_connecting = False

    def _on_ble_disconnected(self, _client: BleakClient) -> None:
        self._ble_connected = False
        self._ble_client = None
        self._ble_device_label = None
        self._ble_rx_buf = ""
        if not (self._rx_serial and self._rx_serial.is_open):
            self._close_session_csv()
        self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})

    async def _disconnect_ble(self) -> None:
        client = self._ble_client
        self._ble_connected = False
        self._ble_client = None
        self._ble_device_label = None
        self._ble_rx_buf = ""
        if client is not None:
            try:
                if client.is_connected:
                    await client.disconnect()
            except Exception:
                pass

    def _on_ble_notify(self, _sender: Any, data: bytearray) -> None:
        if self._rx_serial and self._rx_serial.is_open:
            return
        self._ble_rx_buf += data.decode("utf-8", errors="ignore")
        while "\n" in self._ble_rx_buf:
            line, self._ble_rx_buf = self._ble_rx_buf.split("\n", 1)
            line = line.strip()
            if line.startswith("{"):
                self._process_rx_line(line)

    @staticmethod
    def _discover_candidate_devices() -> list[tuple[str, str]]:
        devices: dict[str, str] = {}
        for path in sorted(glob.glob("/dev/cu.usbmodem*")):
            devices[path] = "USB Modem (macOS)"
        for p in serial.tools.list_ports.comports():
            if p.device.startswith("/dev/cu.usbmodem") or "usbmodem" in p.device.lower():
                devices[p.device] = p.description or "USB Serial Device"
        return sorted(devices.items(), key=lambda x: x[0])

    @staticmethod
    def _probe_port(device: str) -> str:
        try:
            with serial.Serial(device, BAUD_RATE, timeout=0.35, write_timeout=0.5) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(b"PING\n")
                ser.flush()
                deadline = time.monotonic() + 0.5
                while time.monotonic() < deadline:
                    line = ser.readline().decode("utf-8", errors="ignore").strip()
                    if line == "PONG_GROUND_RX":
                        return "ground_rx"
                    if line == "PONG_FLIGHT_TX":
                        return "flight_tx"
        except Exception:
            pass
        return "unknown"

    def scan_ports(self) -> list[PortInfo]:
        with self._scan_lock:
            candidates = self._discover_candidate_devices()
            candidate_names = {d for d, _ in candidates}

            # Clear disconnected ports
            if self._rx_port and self._rx_port not in candidate_names:
                self._stop_rx_reader()
                self._rx_port = None
                self._rx_manual = False
            if self._rx2_port and self._rx2_port not in candidate_names:
                self._stop_rx2_reader()
                self._rx2_port = None
                self._rx2_manual = False
            if self._tx_port and self._tx_port not in candidate_names:
                self._tx_port = None
                self._tx_manual = False

            updated_ports: list[PortInfo] = []
            for dev, desc in candidates:
                if (dev == self._rx_port and self._rx_serial and self._rx_serial.is_open) or (
                    dev == self._rx2_port and self._rx2_serial and self._rx2_serial.is_open
                ):
                    role = "ground_rx"
                elif dev == self._tx_port:
                    role = "flight_tx"
                else:
                    role = self._probe_port(dev)

                updated_ports.append(PortInfo(device=dev, description=desc, role=role))

                if role == "ground_rx":
                    if not self._rx_manual and self._rx_port is None and dev != self._rx2_port:
                        self._start_rx_reader(dev)
                    elif not self._rx2_manual and self._rx2_port is None and dev != self._rx_port:
                        self._start_rx2_reader(dev)
                elif role == "flight_tx" and not self._tx_manual and self._tx_port is None:
                    self._tx_port = dev

            self._available_ports = updated_ports
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return updated_ports

    def select_rx_port(self, device: Optional[str]) -> StatusResponse:
        with self._scan_lock:
            self._stop_rx_reader()
            if device is None:
                self._rx_port = None
                self._rx_manual = True
            else:
                self._rx_manual = True
                self._start_rx_reader(device)
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return self.get_status()

    def select_rx2_port(self, device: Optional[str]) -> StatusResponse:
        with self._scan_lock:
            self._stop_rx2_reader()
            if device is None:
                self._rx2_port = None
                self._rx2_manual = True
            else:
                if device == self._rx_port:
                    self._stop_rx_reader()
                    self._rx_port = None
                self._rx2_manual = True
                self._start_rx2_reader(device)
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return self.get_status()

    def select_tx_port(self, device: Optional[str]) -> StatusResponse:
        with self._scan_lock:
            self._tx_manual = True
            self._tx_port = device
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return self.get_status()

    def get_status(self) -> StatusResponse:
        usb_rx_open = bool(self._rx_serial and self._rx_serial.is_open)
        rx_connected = usb_rx_open or self._ble_connected
        rx_port = self._rx_port if usb_rx_open else self._ble_device_label
        rx2_open = bool(self._rx2_serial and self._rx2_serial.is_open)
        return StatusResponse(
            rx_port=rx_port,
            rx_connected=rx_connected,
            rx2_port=self._rx2_port if rx2_open else None,
            rx2_connected=rx2_open,
            tx_port=self._tx_port,
            tx_connected=bool(self._tx_port),
            available_ports=self._available_ports,
            session_log_file=self._session_csv_path.name if self._session_csv_path else None,
            packet_count=self._packet_count,
            packet_loss=self._packet_loss,
            rx2_packet_count=self._rx2_packet_count,
            rx2_packet_loss=self._rx2_packet_loss,
        )

    def _open_session_csv(self) -> None:
        if self._session_csv_file is not None:
            return
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        self._session_csv_path = LOGS_DIR / f"session_{stamp}.csv"
        self._session_csv_file = open(self._session_csv_path, "w", newline="", encoding="utf-8")
        self._session_csv_writer = csv.writer(self._session_csv_file)
        self._session_csv_writer.writerow(
            ["received_iso", "pkt", "ts", "ax", "ay", "az", "gx", "gy", "gz", "vbat", "rssi", "snr"]
        )
        self._session_csv_file.flush()

    def _close_session_csv(self) -> None:
        if self._session_csv_file is not None:
            try:
                self._session_csv_file.flush()
                self._session_csv_file.close()
            except Exception:
                pass
        self._session_csv_file = None
        self._session_csv_writer = None

    def _open_rx2_csv(self) -> None:
        if self._rx2_csv_file is not None:
            return
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        self._rx2_csv_path = LOGS_DIR / f"session_rx2_{stamp}.csv"
        self._rx2_csv_file = open(self._rx2_csv_path, "w", newline="", encoding="utf-8")
        self._rx2_csv_writer = csv.writer(self._rx2_csv_file)
        self._rx2_csv_writer.writerow(
            ["received_iso", "pkt", "ts", "ax", "ay", "az", "gx", "gy", "gz", "vbat", "rssi", "snr"]
        )
        self._rx2_csv_file.flush()

    def _close_rx2_csv(self) -> None:
        if self._rx2_csv_file is not None:
            try:
                self._rx2_csv_file.flush()
                self._rx2_csv_file.close()
            except Exception:
                pass
        self._rx2_csv_file = None
        self._rx2_csv_writer = None

    def _start_rx2_reader(self, device: str) -> None:
        self._stop_rx2_reader()
        try:
            ser = serial.Serial(device, BAUD_RATE, timeout=0.1)
            ser.dtr = True
        except Exception:
            self._rx2_port = None
            return

        self._rx2_port = device
        self._rx2_serial = ser
        self._rx2_stop.clear()
        self._rx2_packet_count = 0
        self._rx2_packet_loss = 0
        self._rx2_last_pkt_id = None
        self._open_rx2_csv()

        self._rx2_thread = threading.Thread(target=self._rx2_reader_loop, daemon=True)
        self._rx2_thread.start()

    def _stop_rx2_reader(self) -> None:
        self._rx2_stop.set()
        if self._rx2_thread and self._rx2_thread.is_alive():
            self._rx2_thread.join(timeout=1.0)
        self._rx2_thread = None
        if self._rx2_serial:
            try:
                self._rx2_serial.close()
            except Exception:
                pass
        self._rx2_serial = None
        self._close_rx2_csv()

    def _process_rx2_line(self, line: str) -> None:
        try:
            payload = json.loads(line)
            frame = TelemetryFrame.model_validate(payload)

            if self._rx2_last_pkt_id is not None and frame.pkt > self._rx2_last_pkt_id + 1:
                self._rx2_packet_loss += frame.pkt - self._rx2_last_pkt_id - 1
            self._rx2_last_pkt_id = frame.pkt
            self._rx2_packet_count += 1

            if self._rx2_csv_writer and self._rx2_csv_file:
                self._rx2_csv_writer.writerow([
                    datetime.now().isoformat(timespec="milliseconds"),
                    frame.pkt,
                    frame.ts,
                    frame.ax,
                    frame.ay,
                    frame.az,
                    frame.gx,
                    frame.gy,
                    frame.gz,
                    frame.vbat,
                    frame.rssi,
                    frame.snr,
                ])
                if self._rx2_packet_count % 20 == 0:
                    self._rx2_csv_file.flush()

            self._broadcast_json({
                "type": "telem_rx2",
                "data": frame.model_dump(),
                "stats": {
                    "packet_count": self._rx2_packet_count,
                    "packet_loss": self._rx2_packet_loss,
                },
            })
        except Exception:
            pass

    def _rx2_reader_loop(self) -> None:
        ser = self._rx2_serial
        if not ser:
            return

        while not self._rx2_stop.is_set():
            try:
                raw = ser.readline()
                if not raw:
                    continue
                line = raw.decode("utf-8", errors="ignore").strip()
                if not line.startswith("{"):
                    continue
                self._process_rx2_line(line)
            except serial.SerialException:
                break
            except Exception:
                continue

        if not self._rx2_stop.is_set():
            self._rx2_port = None
            if self._rx2_serial:
                try:
                    self._rx2_serial.close()
                except Exception:
                    pass
                self._rx2_serial = None
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})

    def _start_rx_reader(self, device: str) -> None:
        self._stop_rx_reader()
        if self._ble_connected and self._loop and not self._loop.is_closed():
            asyncio.run_coroutine_threadsafe(self._disconnect_ble(), self._loop)
        try:
            ser = serial.Serial(device, BAUD_RATE, timeout=0.1)
            ser.dtr = True
        except Exception:
            self._rx_port = None
            return

        self._rx_port = device
        self._rx_serial = ser
        self._rx_stop.clear()
        self._packet_count = 0
        self._packet_loss = 0
        self._last_pkt_id = None
        self._open_session_csv()

        self._rx_thread = threading.Thread(target=self._rx_reader_loop, daemon=True)
        self._rx_thread.start()

    def _stop_rx_reader(self) -> None:
        self._rx_stop.set()
        if self._rx_thread and self._rx_thread.is_alive():
            self._rx_thread.join(timeout=1.0)
        self._rx_thread = None
        if self._rx_serial:
            try:
                self._rx_serial.close()
            except Exception:
                pass
        self._rx_serial = None
        self._close_session_csv()

    def _process_rx_line(self, line: str) -> None:
        try:
            payload = json.loads(line)
            frame = TelemetryFrame.model_validate(payload)

            if self._last_pkt_id is not None and frame.pkt > self._last_pkt_id + 1:
                self._packet_loss += frame.pkt - self._last_pkt_id - 1
            self._last_pkt_id = frame.pkt
            self._packet_count += 1

            if self._session_csv_writer and self._session_csv_file:
                self._session_csv_writer.writerow([
                    datetime.now().isoformat(timespec="milliseconds"),
                    frame.pkt,
                    frame.ts,
                    frame.ax,
                    frame.ay,
                    frame.az,
                    frame.gx,
                    frame.gy,
                    frame.gz,
                    frame.vbat,
                    frame.rssi,
                    frame.snr,
                ])
                if self._packet_count % 20 == 0:
                    self._session_csv_file.flush()

            self._broadcast_json({
                "type": "telem",
                "data": frame.model_dump(),
                "stats": {
                    "packet_count": self._packet_count,
                    "packet_loss": self._packet_loss,
                },
            })
        except Exception:
            pass

    def _rx_reader_loop(self) -> None:
        ser = self._rx_serial
        if not ser:
            return

        while not self._rx_stop.is_set():
            try:
                raw = ser.readline()
                if not raw:
                    continue
                line = raw.decode("utf-8", errors="ignore").strip()
                if not line:
                    continue
                if line.startswith("AFH ") or line.startswith("RECOVERY_HUNT_") or line.startswith("CMD_"):
                    self._rx_last_reply = line
                    self._rx_reply_event.set()
                    if line.startswith("AFH "):
                        parsed = self._parse_rx_afh(line)
                        if parsed is not None:
                            self._broadcast_json({"type": "rx_afh", "data": parsed})
                    continue
                if not line.startswith("{"):
                    continue
                if '"lora_ack"' in line or '"lora_dump_' in line:
                    self._process_rx_lora_event(line)
                    continue
                self._process_rx_line(line)
            except serial.SerialException:
                break
            except Exception:
                continue

        # Port dropped unexpectedly
        if not self._rx_stop.is_set():
            self._rx_port = None
            if self._rx_serial:
                try:
                    self._rx_serial.close()
                except Exception:
                    pass
                self._rx_serial = None
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})

    # ========================================================================
    # Flight TX USB Flash Operations
    # ========================================================================
    def get_flash_info(self) -> FlashInfoResponse:
        if not self._tx_port:
            raise RuntimeError("No Flight TX board connected via USB.")

        with self._tx_lock:
            with serial.Serial(self._tx_port, BAUD_RATE, timeout=1.0, write_timeout=1.0) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(b"INFO\n")
                ser.flush()
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    line = ser.readline().decode("utf-8", errors="ignore").strip()
                    match = re.match(r"INFO\s+used=(\d+)\s+total=(\d+)\s+records=(\d+)", line)
                    if match:
                        used = int(match.group(1))
                        total = int(match.group(2))
                        records = int(match.group(3))
                        pct = (used / total * 100.0) if total > 0 else 0.0
                        return FlashInfoResponse(
                            used_bytes=used,
                            total_bytes=total,
                            record_count=records,
                            percent_used=round(pct, 2),
                        )
        raise RuntimeError("Timed out waiting for INFO response from Flight TX.")

    def dump_flash(self, expected_records: Optional[int] = None) -> tuple[Path, int]:
        if not self._tx_port:
            raise RuntimeError("No Flight TX board connected via USB.")

        if expected_records is None:
            try:
                expected_records = self.get_flash_info().record_count
            except Exception:
                expected_records = 0

        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        out_path = LOGS_DIR / f"flight_full_{stamp}.csv"
        records_written = 0

        with self._tx_lock:
            with serial.Serial(self._tx_port, BAUD_RATE, timeout=2.0, write_timeout=1.0) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(b"DUMP\n")
                ser.flush()

                with open(out_path, "w", newline="", encoding="utf-8") as f:
                    header_written = False
                    last_progress_ts = time.monotonic()
                    deadline = time.monotonic() + 120.0

                    while time.monotonic() < deadline:
                        raw = ser.readline()
                        if not raw:
                            continue
                        line = raw.decode("utf-8", errors="ignore").strip()
                        if not line:
                            continue
                        if line == "EOF_DUMP":
                            break
                        if not header_written and line.startswith("timestamp_ms,"):
                            f.write(line + "\n")
                            header_written = True
                            continue

                        if not header_written:
                            f.write("timestamp_ms,ax,ay,az,gx,gy,gz,vbat\n")
                            header_written = True

                        f.write(line + "\n")
                        records_written += 1

                        now = time.monotonic()
                        if now - last_progress_ts >= 0.15:
                            last_progress_ts = now
                            pct = (
                                min(99.0, (records_written / expected_records) * 100.0)
                                if expected_records and expected_records > 0
                                else 0.0
                            )
                            self._broadcast_json({
                                "type": "dump_progress",
                                "records_read": records_written,
                                "total_records": expected_records or records_written,
                                "percent": round(pct, 1),
                            })

        self._broadcast_json({
            "type": "dump_progress",
            "records_read": records_written,
            "total_records": records_written,
            "percent": 100.0,
        })
        return out_path, records_written

    def erase_flash(self) -> None:
        if not self._tx_port:
            raise RuntimeError("No Flight TX board connected via USB.")

        with self._tx_lock:
            with serial.Serial(self._tx_port, BAUD_RATE, timeout=1.0, write_timeout=1.0) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(b"ERASE\n")
                ser.flush()
                deadline = time.monotonic() + 35.0
                while time.monotonic() < deadline:
                    line = ser.readline().decode("utf-8", errors="ignore").strip()
                    if line == "ERASE_OK":
                        return
        raise RuntimeError("Timed out waiting for ERASE_OK from Flight TX.")

    def set_tx_standby_mode(self, mode: str) -> str:
        if not self._tx_port:
            raise RuntimeError("No Flight TX board connected via USB.")

        cmd_map = {
            "auto": (b"AUTO_ON\n", "AUTO_STANDBY_ON"),
            "keep_on": (b"AUTO_OFF\n", "AUTO_STANDBY_OFF"),
            "standby": (b"STANDBY\n", "STANDBY_ON"),
        }
        if mode not in cmd_map:
            raise RuntimeError(f"Unsupported standby mode: {mode}")
        cmd_bytes, expected = cmd_map[mode]

        with self._tx_lock:
            with serial.Serial(self._tx_port, BAUD_RATE, timeout=1.0, write_timeout=1.0) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(cmd_bytes)
                ser.flush()
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    line = ser.readline().decode("utf-8", errors="ignore").strip()
                    if line == expected:
                        return line
        raise RuntimeError(f"Timed out waiting for {expected} from Flight TX.")

    # ========================================================================
    # Developer AFH & Recovery Diagnostics
    # ========================================================================
    @staticmethod
    def _parse_rx_afh(line: str) -> Optional[dict[str, Any]]:
        match = re.match(
            r"AFH\s+state=(\S+)\s+phy=(\S+)\s+ch=(\d+)\s+freq=([\d.]+)\s+"
            r"mask=0x([0-9A-Fa-f]+)\s+active=(\d+)\s+missed=(\d+)\s+"
            r"hops=(\d+)\s+losses=(\d+)",
            line,
        )
        if not match:
            return None
        return {
            "state": match.group(1),
            "phy": match.group(2),
            "ch": int(match.group(3)),
            "freq": float(match.group(4)),
            "mask": int(match.group(5), 16),
            "active": int(match.group(6)),
            "missed": int(match.group(7)),
            "hops": int(match.group(8)),
            "losses": int(match.group(9)),
            "raw": line,
        }

    def send_rx_command(self, command: str) -> Optional[str]:
        if not (self._rx_serial and self._rx_serial.is_open):
            raise RuntimeError("No Ground RX board connected via USB Serial.")
        self._rx_last_reply = None
        self._rx_reply_event.clear()
        with self._rx_write_lock:
            self._rx_serial.write(f"{command}\n".encode("ascii"))
            self._rx_serial.flush()
        self._rx_reply_event.wait(timeout=1.5)
        return self._rx_last_reply

    def get_tx_afh_info(self) -> TxAfhResponse:
        if not self._tx_port:
            raise RuntimeError("No Flight TX board connected via USB.")

        with self._tx_lock:
            with serial.Serial(self._tx_port, BAUD_RATE, timeout=1.0, write_timeout=1.0) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(b"AFH\n")
                ser.flush()
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    line = ser.readline().decode("utf-8", errors="ignore").strip()
                    match = re.match(
                        r"AFH\s+ch=(\d+)\s+freq=([\d.]+)\s+mask=0x([0-9A-Fa-f]+)\s+"
                        r"active=(\d+)\s+hops=(\d+)\s+noise=([-\d.,]+)",
                        line,
                    )
                    if match:
                        noise_vals = [float(v) for v in match.group(6).split(",") if v]
                        return TxAfhResponse(
                            ch=int(match.group(1)),
                            freq=float(match.group(2)),
                            mask=int(match.group(3), 16),
                            active=int(match.group(4)),
                            hops=int(match.group(5)),
                            noise_dbm=noise_vals,
                            raw=line,
                        )
        raise RuntimeError("Timed out waiting for AFH response from Flight TX.")

    def _open_lora_dump_csv(self) -> Path:
        self._close_lora_dump_csv()
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        path = LOGS_DIR / f"flight_lora_{stamp}.csv"
        f = open(path, "w", newline="", encoding="utf-8")
        writer = csv.writer(f)
        writer.writerow(["timestamp_ms", "ax", "ay", "az", "gx", "gy", "gz", "vbat"])
        self._lora_dump_csv_path = path
        self._lora_dump_csv_file = f
        self._lora_dump_csv_writer = writer
        self._lora_dump_records = 0
        return path

    def _close_lora_dump_csv(self) -> Optional[str]:
        name = self._lora_dump_csv_path.name if self._lora_dump_csv_path else None
        if self._lora_dump_csv_file:
            try:
                self._lora_dump_csv_file.flush()
                self._lora_dump_csv_file.close()
            except Exception:
                pass
        self._lora_dump_csv_file = None
        self._lora_dump_csv_writer = None
        self._lora_dump_csv_path = None
        return name

    def _process_rx_lora_event(self, line: str) -> None:
        try:
            payload = json.loads(line)
        except Exception:
            return
        evt_type = payload.get("type")
        if evt_type == "lora_ack":
            self._lora_last_ack = payload
            self._lora_ack_event.set()
            self._broadcast_json({"type": "lora_ack", "data": payload})
        elif evt_type == "lora_dump_chunk":
            if not self._lora_dump_csv_file:
                self._open_lora_dump_csv()
            recs = payload.get("recs") or []
            if self._lora_dump_csv_writer and self._lora_dump_csv_file:
                for rec in recs:
                    self._lora_dump_csv_writer.writerow(rec)
                    self._lora_dump_records += 1
                self._lora_dump_csv_file.flush()
            idx = int(payload.get("idx", 0))
            total = int(payload.get("total", 0))
            pct = round(((idx + 1) / total * 100.0), 1) if total > 0 else 0.0
            self._broadcast_json({
                "type": "lora_dump_progress",
                "chunk_idx": idx,
                "total_chunks": total,
                "records_read": self._lora_dump_records,
                "percent": pct,
                "filename": self._lora_dump_csv_path.name if self._lora_dump_csv_path else None,
            })
        elif evt_type == "lora_dump_done":
            filename = self._close_lora_dump_csv()
            self._broadcast_json({
                "type": "lora_dump_done",
                "chunks": payload.get("chunks", 0),
                "total": payload.get("total", 0),
                "aborted": bool(payload.get("aborted", False)),
                "records_written": self._lora_dump_records,
                "filename": filename,
            })

    def _send_lora_cmd_and_wait_ack(self, serial_cmd: str, timeout: float = 12.0) -> dict[str, Any]:
        if not (self._rx_serial and self._rx_serial.is_open):
            raise RuntimeError("No Ground RX board connected via USB Serial.")
        self._lora_last_ack = None
        self._lora_ack_event.clear()
        self._rx_last_reply = None
        self._rx_reply_event.clear()
        with self._rx_write_lock:
            self._rx_serial.write(f"{serial_cmd}\n".encode("ascii"))
            self._rx_serial.flush()
        self._rx_reply_event.wait(timeout=1.5)
        queued_reply = self._rx_last_reply
        if not self._lora_ack_event.wait(timeout=timeout):
            raise RuntimeError(
                f"Timed out waiting for Rocket ACK over LoRa for '{serial_cmd}'. "
                "Make sure Rocket is stationary on the pad, in Standby, or in Recovery."
            )
        ack = dict(self._lora_last_ack or {})
        ack["queued_reply"] = queued_reply
        return ack

    def lora_set_recovery_channel(self, ch: int) -> dict[str, Any]:
        if ch < 0 or ch > 15:
            raise RuntimeError("Recovery channel must be between 0 and 15.")
        return self._send_lora_cmd_and_wait_ack(f"CMD_SET_REC_CH {ch}")

    def lora_get_flash_info(self) -> dict[str, Any]:
        return self._send_lora_cmd_and_wait_ack("CMD_GET_INFO")

    def lora_erase_flash(self) -> dict[str, Any]:
        return self._send_lora_cmd_and_wait_ack("CMD_ERASE_FLASH")

    def lora_start_dump(self, start_chunk: int = 0) -> dict[str, Any]:
        if start_chunk < 0:
            raise RuntimeError("start_chunk must be >= 0")
        self._open_lora_dump_csv()
        try:
            ack = self._send_lora_cmd_and_wait_ack(f"CMD_DUMP_START {start_chunk}")
            if ack.get("status") != 0 or int(ack.get("total_chunks") or 0) == 0:
                self._close_lora_dump_csv()
            return ack
        except Exception:
            self._close_lora_dump_csv()
            raise

    def lora_abort_dump(self) -> Optional[str]:
        return self.send_rx_command("CMD_DUMP_ABORT")

    def set_tx_recovery_mode(self, enable: bool) -> str:
        if not self._tx_port:
            raise RuntimeError("No Flight TX board connected via USB.")

        cmd_bytes = b"RECOVERY\n" if enable else b"WAKE\n"
        expected = "RECOVERY_ON" if enable else "STANDBY_OFF"

        with self._tx_lock:
            with serial.Serial(self._tx_port, BAUD_RATE, timeout=1.0, write_timeout=1.0) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(cmd_bytes)
                ser.flush()
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    line = ser.readline().decode("utf-8", errors="ignore").strip()
                    if line == expected:
                        return line
        raise RuntimeError(f"Timed out waiting for {expected} from Flight TX.")
