import asyncio
import csv
import glob
import json
import os
import re
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from typing import Any, Optional, Set

import serial
import serial.tools.list_ports
from bleak import BleakClient, BleakScanner
from fastapi import WebSocket

from .models import (
    FlashInfoResponse,
    GroundStationInfo,
    GsNoiseScanResponse,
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

GENERIC_USB_DESCRIPTIONS = {
    "xiao nrf52840 sense",
    "xiao nrf52840",
    "usb modem (macos)",
    "usb serial device",
    "n/a",
    "",
}

CSV_HEADER = [
    "received_iso",
    "gs",
    "pkt",
    "ts",
    "ax",
    "ay",
    "az",
    "gx",
    "gy",
    "gz",
    "vbat",
    "rssi",
    "snr",
    "ch",
    "freq",
    "mask",
    "mode",
    "lat",
    "lon",
    "alt_m",
    "sats",
    "gps_ok",
]


def _station_sort_key(station_id: str) -> tuple[Any, ...]:
    parts = re.split(r"(\d+)", station_id)
    key: list[Any] = []
    for p in parts:
        if p.isdigit():
            key.append((0, int(p)))
        else:
            key.append((1, p.lower()))
    return tuple(key)


def _safe_filename_part(value: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", value).strip("_")
    return cleaned or "gs"


def _is_generic_description(desc: str) -> bool:
    return desc.strip().lower() in GENERIC_USB_DESCRIPTIONS


class GroundStationConn:
    def __init__(
        self,
        station_id: str,
        name: str,
        device: str,
        ser: serial.Serial,
    ) -> None:
        self.station_id = station_id
        self.name = name
        self.device = device
        self.transport: str = "usb"
        self.ser: Optional[serial.Serial] = ser
        self.thread: Optional[threading.Thread] = None
        self.stop_event = threading.Event()
        self.write_lock = threading.Lock()
        self.reply_event = threading.Event()
        self.last_reply: Optional[str] = None
        self.lora_ack_event = threading.Event()
        self.lora_last_ack: Optional[dict[str, Any]] = None

        self.csv_path: Optional[Path] = None
        self.csv_file: Optional[Any] = None
        self.csv_writer: Optional[Any] = None

        self.packet_count = 0
        self.packet_loss = 0
        self.last_pkt_id: Optional[int] = None
        self.latest_rssi: Optional[float] = None
        self.latest_snr: Optional[float] = None
        self.latest_ch: Optional[int] = None
        self.latest_freq: Optional[float] = None
        self.latest_mode: Optional[str] = None
        self.last_rx_monotonic: Optional[float] = None
        self.afh_status: Optional[dict[str, Any]] = None

    @property
    def is_open(self) -> bool:
        return bool(self.ser and self.ser.is_open)

    def open_csv(self) -> None:
        if self.csv_file is not None:
            return
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        safe_id = _safe_filename_part(self.station_id)
        self.csv_path = LOGS_DIR / f"session_{safe_id}_{stamp}.csv"
        self.csv_file = open(self.csv_path, "w", newline="", encoding="utf-8")
        self.csv_writer = csv.writer(self.csv_file)
        self.csv_writer.writerow(CSV_HEADER)
        self.csv_file.flush()

    def close_csv(self) -> None:
        if self.csv_file is not None:
            try:
                self.csv_file.flush()
                self.csv_file.close()
            except Exception:
                pass
        self.csv_file = None
        self.csv_writer = None

    def to_info(self) -> GroundStationInfo:
        return GroundStationInfo(
            station_id=self.station_id,
            name=self.name,
            device=self.device,
            transport="usb",
            connected=self.is_open,
            packet_count=self.packet_count,
            packet_loss=self.packet_loss,
            latest_rssi=self.latest_rssi,
            latest_snr=self.latest_snr,
            latest_ch=self.latest_ch,
            latest_freq=self.latest_freq,
            latest_mode=self.latest_mode,
            session_log_file=self.csv_path.name if self.csv_path else None,
            afh_status=self.afh_status,
        )


class SerialManager:
    def __init__(self) -> None:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)

        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._clients: Set[WebSocket] = set()
        self._clients_lock = threading.Lock()

        # Multi-ground-station USB registry (keyed by device path)
        self._stations: dict[str, GroundStationConn] = {}
        self._stations_lock = threading.Lock()
        self._manually_disconnected: Set[str] = set()
        self._uplink_station_id: Optional[str] = None

        self._tx_port: Optional[str] = None
        self._tx_name: Optional[str] = None
        self._tx_manual: bool = False

        # BLE fallback state (used only when 0 USB ground stations are connected)
        self._ble_client: Optional[BleakClient] = None
        self._ble_connected: bool = False
        self._ble_device_label: Optional[str] = None
        self._ble_station_name: Optional[str] = None
        self._ble_rx_buf: str = ""
        self._ble_connecting: bool = False
        self._ble_csv_path: Optional[Path] = None
        self._ble_csv_file: Optional[Any] = None
        self._ble_csv_writer: Optional[Any] = None
        self._ble_packet_count = 0
        self._ble_packet_loss = 0
        self._ble_last_pkt_id: Optional[int] = None
        self._ble_latest_rssi: Optional[float] = None
        self._ble_latest_snr: Optional[float] = None
        self._ble_latest_ch: Optional[int] = None
        self._ble_latest_freq: Optional[float] = None
        self._ble_latest_mode: Optional[str] = None

        # Cross-station diversity deduplicator (merged telemetry stream)
        self._diversity_lock = threading.Lock()
        self._seen_pkt_deque: deque[int] = deque(maxlen=256)
        self._seen_pkt_set: Set[int] = set()
        self._merged_packet_count = 0
        self._merged_packet_loss = 0
        self._merged_last_pkt_id: Optional[int] = None

        self._tx_lock = threading.Lock()
        self._lora_dump_csv_path: Optional[Path] = None
        self._lora_dump_csv_file: Optional[Any] = None
        self._lora_dump_csv_writer: Optional[Any] = None
        self._lora_dump_records: int = 0
        self._lora_dump_station_id: Optional[str] = None

        self._scan_lock = threading.Lock()
        self._available_ports: list[PortInfo] = []

        self._running = False
        self._scan_task: Optional[asyncio.Task] = None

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
        with self._stations_lock:
            conns = list(self._stations.values())
            self._stations.clear()
        for conn in conns:
            self._stop_station_conn(conn)
        await self._disconnect_ble()
        self._close_ble_csv()
        self._close_lora_dump_csv()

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

    def _sorted_usb_stations(self) -> list[GroundStationConn]:
        with self._stations_lock:
            conns = [c for c in self._stations.values() if c.is_open]
        conns.sort(key=lambda c: (_station_sort_key(c.station_id), c.device))
        return conns

    def _has_usb_station(self) -> bool:
        with self._stations_lock:
            return any(c.is_open for c in self._stations.values())

    def _find_station(self, station_id_or_device: str) -> Optional[GroundStationConn]:
        with self._stations_lock:
            if station_id_or_device in self._stations:
                c = self._stations[station_id_or_device]
                return c if c.is_open else None
            for c in self._stations.values():
                if c.is_open and (
                    c.station_id == station_id_or_device
                    or c.name == station_id_or_device
                ):
                    return c
        return None

    def _allocate_station_id(self, preferred_name: Optional[str]) -> str:
        with self._stations_lock:
            used = {c.station_id for c in self._stations.values()}
        if preferred_name:
            base = preferred_name.strip()
            if base and base not in used:
                return base
            if base:
                idx = 2
                while f"{base} ({idx})" in used:
                    idx += 1
                return f"{base} ({idx})"
        idx = 1
        while f"GS-{idx}" in used:
            idx += 1
        return f"GS-{idx}"

    async def _auto_discovery_loop(self) -> None:
        while self._running:
            try:
                await asyncio.to_thread(self.scan_ports)
                if (
                    not self._has_usb_station()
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
                name_low = name.lower()
                uuids = [u.lower() for u in (adv.service_uuids or [])]
                if (
                    name.upper().startswith("GS-")
                    or "lawndart" in name_low
                    or BLE_DEVICE_NAME.lower() in name_low
                    or NUS_SERVICE_UUID in uuids
                ):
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

            # If any USB ground station connected while BLE was connecting, prefer USB
            if self._has_usb_station():
                await client.disconnect()
                return

            ble_name = target.name or BLE_DEVICE_NAME
            self._ble_client = client
            self._ble_connected = True
            self._ble_station_name = ble_name
            self._ble_device_label = f"BLE: {ble_name}"
            self._ble_rx_buf = ""
            self._ble_packet_count = 0
            self._ble_packet_loss = 0
            self._ble_last_pkt_id = None
            self._ble_latest_rssi = None
            self._ble_latest_snr = None
            self._ble_latest_ch = None
            self._ble_latest_freq = None
            self._ble_latest_mode = None
            self._open_ble_csv()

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
        self._ble_station_name = None
        self._ble_rx_buf = ""
        self._close_ble_csv()
        self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})

    async def _disconnect_ble(self) -> None:
        client = self._ble_client
        self._ble_connected = False
        self._ble_client = None
        self._ble_device_label = None
        self._ble_station_name = None
        self._ble_rx_buf = ""
        self._close_ble_csv()
        if client is not None:
            try:
                if client.is_connected:
                    await client.disconnect()
            except Exception:
                pass

    def _open_ble_csv(self) -> None:
        if self._ble_csv_file is not None:
            return
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        safe_id = _safe_filename_part(self._ble_station_name or "BLE_RX")
        self._ble_csv_path = LOGS_DIR / f"session_{safe_id}_{stamp}.csv"
        self._ble_csv_file = open(self._ble_csv_path, "w", newline="", encoding="utf-8")
        self._ble_csv_writer = csv.writer(self._ble_csv_file)
        self._ble_csv_writer.writerow(CSV_HEADER)
        self._ble_csv_file.flush()

    def _close_ble_csv(self) -> None:
        if self._ble_csv_file is not None:
            try:
                self._ble_csv_file.flush()
                self._ble_csv_file.close()
            except Exception:
                pass
        self._ble_csv_file = None
        self._ble_csv_writer = None

    def _on_ble_notify(self, _sender: Any, data: bytearray) -> None:
        if self._has_usb_station():
            return
        self._ble_rx_buf += data.decode("utf-8", errors="ignore")
        while "\n" in self._ble_rx_buf:
            line, self._ble_rx_buf = self._ble_rx_buf.split("\n", 1)
            line = line.strip()
            if line.startswith("{"):
                self._process_ble_line(line)

    def _process_ble_line(self, line: str) -> None:
        try:
            payload = json.loads(line)
            frame = TelemetryFrame.model_validate(payload)
            station_name = frame.gs or self._ble_station_name or BLE_DEVICE_NAME
            station_id = f"BLE:{station_name}"
            if frame.gs is None:
                frame.gs = station_name

            if self._ble_last_pkt_id is not None and frame.pkt + 20 < self._ble_last_pkt_id:
                self._ble_last_pkt_id = None
            elif self._ble_last_pkt_id is not None and frame.pkt > self._ble_last_pkt_id + 1:
                self._ble_packet_loss += frame.pkt - self._ble_last_pkt_id - 1
            self._ble_last_pkt_id = frame.pkt
            self._ble_packet_count += 1
            self._ble_latest_rssi = frame.rssi
            self._ble_latest_snr = frame.snr
            self._ble_latest_ch = frame.ch
            self._ble_latest_freq = frame.freq
            self._ble_latest_mode = frame.mode or "AFH"

            if self._ble_csv_writer and self._ble_csv_file:
                self._ble_csv_writer.writerow([
                    datetime.now().isoformat(timespec="milliseconds"),
                    station_name,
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
                    frame.ch,
                    frame.freq,
                    frame.mask,
                    frame.mode or "AFH",
                    frame.lat,
                    frame.lon,
                    frame.alt_m,
                    frame.sats,
                    frame.gps_ok,
                ])
                if self._ble_packet_count % 20 == 0:
                    self._ble_csv_file.flush()

            frame_dict = frame.model_dump()
            self._broadcast_json({
                "type": "gs_telem",
                "station_id": station_id,
                "station_name": station_name,
                "device": self._ble_device_label or station_id,
                "data": frame_dict,
                "stats": {
                    "packet_count": self._ble_packet_count,
                    "packet_loss": self._ble_packet_loss,
                },
            })
            self._record_merged_diversity(station_id, frame_dict, frame.pkt)
        except Exception:
            pass

    @staticmethod
    def _discover_candidate_devices() -> list[tuple[str, str, Optional[str]]]:
        devices: dict[str, tuple[str, Optional[str]]] = {}
        for path in sorted(glob.glob("/dev/cu.usbmodem*")):
            devices[path] = ("USB Modem (macOS)", None)
        for p in serial.tools.list_ports.comports():
            if p.device.startswith("/dev/cu.usbmodem") or "usbmodem" in p.device.lower():
                desc = p.description or "USB Serial Device"
                ser_num = getattr(p, "serial_number", None)
                devices[p.device] = (desc, ser_num)
        return sorted(
            [(dev, info[0], info[1]) for dev, info in devices.items()],
            key=lambda x: x[0],
        )

    @staticmethod
    def _probe_port(device: str, description: str) -> tuple[str, Optional[str]]:
        try:
            with serial.Serial(device, BAUD_RATE, timeout=0.35, write_timeout=0.5) as ser:
                ser.dtr = True
                time.sleep(0.05)
                ser.reset_input_buffer()
                ser.write(b"PING\n")
                ser.flush()
                deadline = time.monotonic() + 0.55
                while time.monotonic() < deadline:
                    line = ser.readline().decode("utf-8", errors="ignore").strip()
                    if line.startswith("PONG_GROUND_RX"):
                        rest = line[len("PONG_GROUND_RX"):].strip()
                        if rest:
                            return "ground_rx", rest
                        if not _is_generic_description(description):
                            return "ground_rx", description.strip()
                        return "ground_rx", None
                    if line.startswith("PONG_FLIGHT_TX"):
                        rest = line[len("PONG_FLIGHT_TX"):].strip()
                        if rest:
                            return "flight_tx", rest
                        if not _is_generic_description(description):
                            return "flight_tx", description.strip()
                        return "flight_tx", "Flight-TX"
        except Exception:
            pass
        return "unknown", None

    def scan_ports(self) -> list[PortInfo]:
        with self._scan_lock:
            candidates = self._discover_candidate_devices()
            candidate_names = {d for d, _, _ in candidates}

            # Clean up disconnected USB ground stations
            to_stop: list[GroundStationConn] = []
            with self._stations_lock:
                for dev in list(self._stations.keys()):
                    conn = self._stations[dev]
                    if dev not in candidate_names or not conn.is_open:
                        to_stop.append(self._stations.pop(dev))
            for conn in to_stop:
                self._stop_station_conn(conn)
                if self._uplink_station_id == conn.station_id:
                    self._uplink_station_id = None

            # Forget manual disconnects once a device is unplugged
            self._manually_disconnected.intersection_update(candidate_names)

            if self._tx_port and self._tx_port not in candidate_names:
                self._tx_port = None
                self._tx_name = None
                self._tx_manual = False

            updated_ports: list[PortInfo] = []
            for dev, desc, ser_num in candidates:
                with self._stations_lock:
                    existing = self._stations.get(dev)
                if existing and existing.is_open:
                    role = "ground_rx"
                    name: Optional[str] = existing.name
                elif dev == self._tx_port:
                    role = "flight_tx"
                    name = self._tx_name or "Flight-TX"
                else:
                    role, name = self._probe_port(dev, desc)

                updated_ports.append(
                    PortInfo(
                        device=dev,
                        description=desc,
                        role=role,  # type: ignore[arg-type]
                        name=name,
                        serial_number=ser_num,
                    )
                )

                if role == "ground_rx":
                    if (
                        existing is None
                        and dev not in self._manually_disconnected
                    ):
                        self._start_station_reader(dev, name)
                elif role == "flight_tx" and not self._tx_manual and self._tx_port is None:
                    self._tx_port = dev
                    self._tx_name = name or "Flight-TX"

            self._available_ports = updated_ports
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return updated_ports

    def connect_gs_port(self, device: str) -> StatusResponse:
        with self._scan_lock:
            self._manually_disconnected.discard(device)
            with self._stations_lock:
                existing = self._stations.get(device)
            if existing and existing.is_open:
                return self.get_status()

            desc = "USB Serial Device"
            for p in self._available_ports:
                if p.device == device:
                    desc = p.description
                    break
            role, name = self._probe_port(device, desc)
            if role == "flight_tx":
                raise RuntimeError(f"{device} appears to be a Flight TX board, not a Ground RX.")
            self._start_station_reader(device, name)
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return self.get_status()

    def disconnect_gs_port(self, device: str) -> StatusResponse:
        with self._scan_lock:
            self._manually_disconnected.add(device)
            conn: Optional[GroundStationConn] = None
            with self._stations_lock:
                conn = self._stations.pop(device, None)
                if conn is None:
                    for dev, c in list(self._stations.items()):
                        if c.station_id == device or c.name == device:
                            self._manually_disconnected.add(dev)
                            conn = self._stations.pop(dev)
                            break
            if conn:
                self._stop_station_conn(conn)
                if self._uplink_station_id == conn.station_id:
                    self._uplink_station_id = None
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return self.get_status()

    def select_uplink_station(self, station_id: Optional[str]) -> StatusResponse:
        with self._scan_lock:
            if not station_id or station_id == "AUTO":
                self._uplink_station_id = None
            else:
                conn = self._find_station(station_id)
                if conn is None:
                    raise RuntimeError(f"Ground station '{station_id}' is not connected via USB.")
                self._uplink_station_id = conn.station_id
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return self.get_status()

    # Backward-compatible RX1 / RX2 port selectors
    def select_rx_port(self, device: Optional[str]) -> StatusResponse:
        if device is None:
            stations = self._sorted_usb_stations()
            if stations:
                return self.disconnect_gs_port(stations[0].device)
            return self.get_status()
        return self.connect_gs_port(device)

    def select_rx2_port(self, device: Optional[str]) -> StatusResponse:
        if device is None:
            stations = self._sorted_usb_stations()
            if len(stations) >= 2:
                return self.disconnect_gs_port(stations[1].device)
            return self.get_status()
        return self.connect_gs_port(device)

    def select_tx_port(self, device: Optional[str]) -> StatusResponse:
        with self._scan_lock:
            self._tx_manual = True
            self._tx_port = device
            self._tx_name = "Flight-TX" if device else None
            self._broadcast_json({"type": "status", "data": self.get_status().model_dump()})
            return self.get_status()

    def get_status(self) -> StatusResponse:
        usb_stations = self._sorted_usb_stations()
        gs_list: list[GroundStationInfo] = [c.to_info() for c in usb_stations]

        if not gs_list and self._ble_connected:
            ble_name = self._ble_station_name or BLE_DEVICE_NAME
            gs_list.append(
                GroundStationInfo(
                    station_id=f"BLE:{ble_name}",
                    name=ble_name,
                    device=self._ble_device_label or f"BLE: {ble_name}",
                    transport="ble",
                    connected=True,
                    packet_count=self._ble_packet_count,
                    packet_loss=self._ble_packet_loss,
                    latest_rssi=self._ble_latest_rssi,
                    latest_snr=self._ble_latest_snr,
                    latest_ch=self._ble_latest_ch,
                    latest_freq=self._ble_latest_freq,
                    latest_mode=self._ble_latest_mode,
                    session_log_file=self._ble_csv_path.name if self._ble_csv_path else None,
                    afh_status=None,
                )
            )

        # Populate legacy rx_*/rx2_* fields from sorted stations [0] and [1]
        if usb_stations:
            s1 = usb_stations[0]
            rx_port: Optional[str] = s1.device
            rx_connected = True
            packet_count = s1.packet_count
            packet_loss = s1.packet_loss
            session_log_file = s1.csv_path.name if s1.csv_path else None
        elif self._ble_connected:
            rx_port = self._ble_device_label
            rx_connected = True
            packet_count = self._ble_packet_count
            packet_loss = self._ble_packet_loss
            session_log_file = self._ble_csv_path.name if self._ble_csv_path else None
        else:
            rx_port = None
            rx_connected = False
            packet_count = 0
            packet_loss = 0
            session_log_file = None

        if len(usb_stations) >= 2:
            s2 = usb_stations[1]
            rx2_port: Optional[str] = s2.device
            rx2_connected = True
            rx2_packet_count = s2.packet_count
            rx2_packet_loss = s2.packet_loss
        else:
            rx2_port = None
            rx2_connected = False
            rx2_packet_count = 0
            rx2_packet_loss = 0

        with self._diversity_lock:
            merged_count = self._merged_packet_count
            merged_loss = self._merged_packet_loss

        return StatusResponse(
            rx_port=rx_port,
            rx_connected=rx_connected,
            rx2_port=rx2_port,
            rx2_connected=rx2_connected,
            tx_port=self._tx_port,
            tx_connected=bool(self._tx_port),
            tx_name=self._tx_name,
            available_ports=self._available_ports,
            session_log_file=session_log_file,
            packet_count=packet_count,
            packet_loss=packet_loss,
            rx2_packet_count=rx2_packet_count,
            rx2_packet_loss=rx2_packet_loss,
            ground_stations=gs_list,
            uplink_station_id=self._uplink_station_id,
            merged_packet_count=merged_count,
            merged_packet_loss=merged_loss,
        )

    def _start_station_reader(self, device: str, preferred_name: Optional[str]) -> Optional[GroundStationConn]:
        # Disconnect BLE automatically as soon as any USB ground station connects
        if self._ble_connected and self._loop and not self._loop.is_closed():
            asyncio.run_coroutine_threadsafe(self._disconnect_ble(), self._loop)

        try:
            ser = serial.Serial(device, BAUD_RATE, timeout=0.1)
            ser.dtr = True
        except Exception:
            return None

        station_id = self._allocate_station_id(preferred_name)
        name = preferred_name.strip() if preferred_name and preferred_name.strip() else station_id
        conn = GroundStationConn(station_id=station_id, name=name, device=device, ser=ser)
        conn.open_csv()

        with self._stations_lock:
            self._stations[device] = conn

        conn.thread = threading.Thread(
            target=self._station_reader_loop,
            args=(conn,),
            daemon=True,
            name=f"gs-reader-{_safe_filename_part(station_id)}",
        )
        conn.thread.start()
        return conn

    def _stop_station_conn(self, conn: GroundStationConn) -> None:
        conn.stop_event.set()
        if conn.thread and conn.thread.is_alive():
            conn.thread.join(timeout=1.0)
        conn.thread = None
        if conn.ser:
            try:
                conn.ser.close()
            except Exception:
                pass
        conn.ser = None
        conn.close_csv()

    def _record_merged_diversity(
        self,
        source_station: str,
        frame_dict: dict[str, Any],
        pkt_id: int,
    ) -> None:
        with self._diversity_lock:
            # Detect Flight TX reboot so packet IDs start fresh
            if (
                self._merged_last_pkt_id is not None
                and pkt_id + 20 < self._merged_last_pkt_id
            ):
                self._seen_pkt_deque.clear()
                self._seen_pkt_set.clear()
                self._merged_last_pkt_id = None

            if pkt_id in self._seen_pkt_set:
                return

            if len(self._seen_pkt_deque) == self._seen_pkt_deque.maxlen:
                oldest = self._seen_pkt_deque.popleft()
                self._seen_pkt_set.discard(oldest)
            self._seen_pkt_deque.append(pkt_id)
            self._seen_pkt_set.add(pkt_id)

            if self._merged_last_pkt_id is not None and pkt_id > self._merged_last_pkt_id + 1:
                self._merged_packet_loss += pkt_id - self._merged_last_pkt_id - 1
            if self._merged_last_pkt_id is None or pkt_id > self._merged_last_pkt_id:
                self._merged_last_pkt_id = pkt_id
            self._merged_packet_count += 1

            merged_stats = {
                "packet_count": self._merged_packet_count,
                "packet_loss": self._merged_packet_loss,
            }

        self._broadcast_json({
            "type": "telem",
            "source_station": source_station,
            "data": frame_dict,
            "stats": merged_stats,
        })

    def _process_station_telem(self, conn: GroundStationConn, line: str) -> None:
        try:
            payload = json.loads(line)
            frame = TelemetryFrame.model_validate(payload)
            if not frame.gs:
                frame.gs = conn.name

            if conn.last_pkt_id is not None and frame.pkt + 20 < conn.last_pkt_id:
                conn.last_pkt_id = None
            elif conn.last_pkt_id is not None and frame.pkt > conn.last_pkt_id + 1:
                conn.packet_loss += frame.pkt - conn.last_pkt_id - 1
            conn.last_pkt_id = frame.pkt
            conn.packet_count += 1
            conn.latest_rssi = frame.rssi
            conn.latest_snr = frame.snr
            conn.latest_ch = frame.ch
            conn.latest_freq = frame.freq
            conn.latest_mode = frame.mode or "AFH"
            conn.last_rx_monotonic = time.monotonic()

            if conn.csv_writer and conn.csv_file:
                conn.csv_writer.writerow([
                    datetime.now().isoformat(timespec="milliseconds"),
                    conn.name,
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
                    frame.ch,
                    frame.freq,
                    frame.mask,
                    frame.mode or "AFH",
                    frame.lat,
                    frame.lon,
                    frame.alt_m,
                    frame.sats,
                    frame.gps_ok,
                ])
                if conn.packet_count % 20 == 0:
                    conn.csv_file.flush()

            frame_dict = frame.model_dump()
            stats = {
                "packet_count": conn.packet_count,
                "packet_loss": conn.packet_loss,
            }

            self._broadcast_json({
                "type": "gs_telem",
                "station_id": conn.station_id,
                "station_name": conn.name,
                "device": conn.device,
                "data": frame_dict,
                "stats": stats,
            })

            # Legacy telem_rx2 emission for the 2nd sorted station
            sorted_stations = self._sorted_usb_stations()
            if len(sorted_stations) >= 2 and sorted_stations[1].device == conn.device:
                self._broadcast_json({
                    "type": "telem_rx2",
                    "station_id": conn.station_id,
                    "data": frame_dict,
                    "stats": stats,
                })

            self._record_merged_diversity(conn.station_id, frame_dict, frame.pkt)
        except Exception:
            pass

    def _station_reader_loop(self, conn: GroundStationConn) -> None:
        ser = conn.ser
        if not ser:
            return

        while not conn.stop_event.is_set():
            try:
                raw = ser.readline()
                if not raw:
                    continue
                line = raw.decode("utf-8", errors="ignore").strip()
                if not line:
                    continue
                if (
                    line.startswith("AFH ")
                    or line.startswith("RECOVERY_HUNT_")
                    or line.startswith("CMD_")
                    or line.startswith("NAME ")
                    or line.startswith("NOISE ")
                    or line.startswith("NOISE_ERR")
                ):
                    conn.last_reply = line
                    conn.reply_event.set()
                    if line.startswith("AFH "):
                        parsed = self._parse_rx_afh(line)
                        if parsed is not None:
                            conn.afh_status = parsed
                            self._broadcast_json({
                                "type": "rx_afh",
                                "station_id": conn.station_id,
                                "data": parsed,
                            })
                    continue
                if not line.startswith("{"):
                    continue
                if '"lora_ack"' in line or '"lora_dump_' in line:
                    self._process_rx_lora_event(conn, line)
                    continue
                self._process_station_telem(conn, line)
            except serial.SerialException:
                break
            except Exception:
                continue

        # Port dropped unexpectedly
        if not conn.stop_event.is_set():
            with self._stations_lock:
                if self._stations.get(conn.device) is conn:
                    self._stations.pop(conn.device, None)
            if self._uplink_station_id == conn.station_id:
                self._uplink_station_id = None
            if conn.ser:
                try:
                    conn.ser.close()
                except Exception:
                    pass
                conn.ser = None
            conn.close_csv()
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
    # Developer AFH & Recovery Diagnostics (Multi-Ground-Station)
    # ========================================================================
    @staticmethod
    def _parse_rx_afh(line: str) -> Optional[dict[str, Any]]:
        match = re.match(
            r"AFH\s+state=(\S+)\s+phy=(\S+)\s+ch=(\d+)\s+freq=([\d.]+)\s+"
            r"mask=0x([0-9A-Fa-f]+)\s+active=(\d+)\s+missed=(\d+)\s+"
            r"hops=(\d+)\s+losses=(\d+)(?:\s+name=(\S+))?",
            line,
        )
        if not match:
            return None
        result: dict[str, Any] = {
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
        if match.group(10):
            result["name"] = match.group(10)
        return result

    def _send_cmd_to_station(self, conn: GroundStationConn, command: str, timeout: float = 1.5) -> Optional[str]:
        if not conn.is_open or conn.ser is None:
            return None
        conn.last_reply = None
        conn.reply_event.clear()
        with conn.write_lock:
            conn.ser.write(f"{command}\n".encode("ascii"))
            conn.ser.flush()
        conn.reply_event.wait(timeout=timeout)
        return conn.last_reply

    def send_rx_command(
        self,
        command: str,
        station_id: Optional[str] = None,
    ) -> tuple[Optional[str], dict[str, Optional[str]]]:
        usb_stations = self._sorted_usb_stations()
        if not usb_stations:
            raise RuntimeError("No Ground RX board connected via USB Serial.")

        if station_id is None or station_id == "ALL":
            targets = usb_stations
        else:
            target = self._find_station(station_id)
            if target is None:
                raise RuntimeError(f"Ground station '{station_id}' is not connected via USB Serial.")
            targets = [target]

        replies: dict[str, Optional[str]] = {}
        threads: list[threading.Thread] = []
        replies_lock = threading.Lock()

        def worker(c: GroundStationConn) -> None:
            rep = self._send_cmd_to_station(c, command)
            with replies_lock:
                replies[c.station_id] = rep

        for c in targets:
            t = threading.Thread(target=worker, args=(c,), daemon=True)
            t.start()
            threads.append(t)
        for t in threads:
            t.join(timeout=2.5)

        if len(targets) == 1:
            summary = replies.get(targets[0].station_id)
        else:
            parts = [
                f"{sid}: {replies.get(sid) or 'no reply'}"
                for sid in sorted(replies.keys(), key=_station_sort_key)
            ]
            summary = " | ".join(parts)
        return summary, replies

    def _resolve_uplink_station(self, station_id: Optional[str] = None) -> GroundStationConn:
        usb_stations = self._sorted_usb_stations()
        if not usb_stations:
            raise RuntimeError("No Ground RX board connected via USB Serial.")

        if station_id and station_id != "AUTO":
            conn = self._find_station(station_id)
            if conn is None:
                raise RuntimeError(f"Ground station '{station_id}' is not connected via USB Serial.")
            return conn

        if self._uplink_station_id:
            conn = self._find_station(self._uplink_station_id)
            if conn is not None:
                return conn

        # Auto-pick station with recent packet (within 5s) and highest latest RSSI
        now = time.monotonic()
        recent = [
            c
            for c in usb_stations
            if c.last_rx_monotonic is not None
            and (now - c.last_rx_monotonic) <= 5.0
            and c.latest_rssi is not None
        ]
        if recent:
            recent.sort(key=lambda c: c.latest_rssi if c.latest_rssi is not None else -999.0, reverse=True)
            return recent[0]

        return usb_stations[0]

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

    def _open_lora_dump_csv(self, station_id: Optional[str] = None) -> Path:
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
        self._lora_dump_station_id = station_id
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
        self._lora_dump_station_id = None
        return name

    def _process_rx_lora_event(self, conn: GroundStationConn, line: str) -> None:
        try:
            payload = json.loads(line)
        except Exception:
            return
        evt_type = payload.get("type")
        if evt_type == "lora_ack":
            payload["station_id"] = conn.station_id
            conn.lora_last_ack = payload
            conn.lora_ack_event.set()
            self._broadcast_json({
                "type": "lora_ack",
                "station_id": conn.station_id,
                "data": payload,
            })
        elif evt_type == "lora_dump_chunk":
            if not self._lora_dump_csv_file:
                self._open_lora_dump_csv(conn.station_id)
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
                "station_id": conn.station_id,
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
                "station_id": conn.station_id,
                "chunks": payload.get("chunks", 0),
                "total": payload.get("total", 0),
                "aborted": bool(payload.get("aborted", False)),
                "records_written": self._lora_dump_records,
                "filename": filename,
            })

    def _send_lora_cmd_and_wait_ack(
        self,
        serial_cmd: str,
        station_id: Optional[str] = None,
        timeout: float = 12.0,
    ) -> dict[str, Any]:
        conn = self._resolve_uplink_station(station_id)
        if not conn.is_open or conn.ser is None:
            raise RuntimeError(f"Ground station '{conn.station_id}' is not open.")
        conn.lora_last_ack = None
        conn.lora_ack_event.clear()
        conn.last_reply = None
        conn.reply_event.clear()
        with conn.write_lock:
            conn.ser.write(f"{serial_cmd}\n".encode("ascii"))
            conn.ser.flush()
        conn.reply_event.wait(timeout=1.5)
        queued_reply = conn.last_reply
        if not conn.lora_ack_event.wait(timeout=timeout):
            raise RuntimeError(
                f"Timed out waiting for Rocket ACK over LoRa via {conn.station_id} for '{serial_cmd}'. "
                "Make sure Rocket is stationary on the pad, in Standby, or in Recovery."
            )
        ack = dict(conn.lora_last_ack or {})
        ack["queued_reply"] = queued_reply
        ack["station_id"] = conn.station_id
        return ack

    def lora_set_recovery_channel(self, ch: int, station_id: Optional[str] = None) -> dict[str, Any]:
        if ch < 0 or ch > 15:
            raise RuntimeError("Recovery channel must be between 0 and 15.")
        return self._send_lora_cmd_and_wait_ack(f"CMD_SET_REC_CH {ch}", station_id=station_id)

    def lora_set_gs_mask(self, mask: int, station_id: Optional[str] = None) -> dict[str, Any]:
        clean = mask & 0xFFFF
        if bin(clean).count("1") < 4:
            raise RuntimeError("Channel mask must keep at least 4 channels active.")
        return self._send_lora_cmd_and_wait_ack(
            f"CMD_SET_GS_MASK 0x{clean:04X}", station_id=station_id
        )

    def scan_gs_noise(self) -> GsNoiseScanResponse:
        usb_stations = self._sorted_usb_stations()
        if not usb_stations:
            raise RuntimeError("No Ground RX board connected via USB Serial.")

        stations_noise: dict[str, list[float]] = {}
        station_masks: dict[str, int] = {}
        lock = threading.Lock()
        threads: list[threading.Thread] = []

        def worker(c: GroundStationConn) -> None:
            rep = self._send_cmd_to_station(c, "SCAN_NOISE", timeout=2.5)
            if not rep:
                return
            match = re.match(r"NOISE\s+([-\d.,]+)\s+clean=0x([0-9A-Fa-f]+)", rep)
            if not match:
                return
            vals = [float(v) for v in match.group(1).split(",") if v]
            mask = int(match.group(2), 16) & 0xFFFF
            if len(vals) == 16:
                with lock:
                    stations_noise[c.station_id] = vals
                    station_masks[c.station_id] = mask

        for c in usb_stations:
            t = threading.Thread(target=worker, args=(c,), daemon=True)
            t.start()
            threads.append(t)
        for t in threads:
            t.join(timeout=3.5)

        if not stations_noise:
            raise RuntimeError("No ground stations returned a valid NOISE scan.")

        combined_mask = 0xFFFF
        for m in station_masks.values():
            combined_mask &= m

        # Ensure at least 4 quietest channels (worst-case across stations) stay active
        if bin(combined_mask).count("1") < 4:
            worst = [
                max(vals[ch] for vals in stations_noise.values())
                for ch in range(16)
            ]
            while bin(combined_mask).count("1") < 4:
                candidates = [(worst[ch], ch) for ch in range(16) if not (combined_mask & (1 << ch))]
                candidates.sort()
                combined_mask |= 1 << candidates[0][1]

        return GsNoiseScanResponse(
            stations=stations_noise,
            station_masks=station_masks,
            combined_mask=combined_mask,
        )

    def lora_get_flash_info(self, station_id: Optional[str] = None) -> dict[str, Any]:
        return self._send_lora_cmd_and_wait_ack("CMD_GET_INFO", station_id=station_id)

    def lora_erase_flash(self, station_id: Optional[str] = None) -> dict[str, Any]:
        return self._send_lora_cmd_and_wait_ack("CMD_ERASE_FLASH", station_id=station_id)

    def lora_start_dump(self, start_chunk: int = 0, station_id: Optional[str] = None) -> dict[str, Any]:
        if start_chunk < 0:
            raise RuntimeError("start_chunk must be >= 0")
        conn = self._resolve_uplink_station(station_id)
        self._open_lora_dump_csv(conn.station_id)
        try:
            ack = self._send_lora_cmd_and_wait_ack(f"CMD_DUMP_START {start_chunk}", station_id=conn.station_id)
            if ack.get("status") != 0 or int(ack.get("total_chunks") or 0) == 0:
                self._close_lora_dump_csv()
            return ack
        except Exception:
            self._close_lora_dump_csv()
            raise

    def lora_abort_dump(self, station_id: Optional[str] = None) -> Optional[str]:
        target_id = station_id or self._lora_dump_station_id
        if target_id:
            summary, _ = self.send_rx_command("CMD_DUMP_ABORT", station_id=target_id)
            return summary
        summary, _ = self.send_rx_command("CMD_DUMP_ABORT", station_id="ALL")
        return summary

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
