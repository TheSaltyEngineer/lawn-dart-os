from typing import Any, Literal, Optional
from pydantic import BaseModel


class TelemetryFrame(BaseModel):
    type: Literal["telem"] = "telem"
    pkt: int
    ts: int
    ax: float
    ay: float
    az: float
    gx: float
    gy: float
    gz: float
    vbat: float
    rssi: float
    snr: float
    ch: Optional[int] = None
    freq: Optional[float] = None
    mask: Optional[int] = None
    mode: Optional[str] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    alt_m: Optional[float] = None
    sats: Optional[int] = None
    fix_age_s: Optional[int] = None
    gps_ok: Optional[int] = None
    low_bat: Optional[int] = None
    rec_ch: Optional[int] = None
    armed: Optional[int] = None
    has_flash: Optional[int] = None
    gs: Optional[str] = None


class PortInfo(BaseModel):
    device: str
    description: str
    role: Literal["ground_rx", "flight_tx", "unknown"] = "unknown"
    name: Optional[str] = None
    serial_number: Optional[str] = None


class GroundStationInfo(BaseModel):
    station_id: str
    name: str
    device: str
    transport: Literal["usb", "ble"] = "usb"
    connected: bool = True
    packet_count: int = 0
    packet_loss: int = 0
    latest_rssi: Optional[float] = None
    latest_snr: Optional[float] = None
    latest_ch: Optional[int] = None
    latest_freq: Optional[float] = None
    latest_mode: Optional[str] = None
    session_log_file: Optional[str] = None
    afh_status: Optional[dict[str, Any]] = None


class StatusResponse(BaseModel):
    rx_port: Optional[str] = None
    rx_connected: bool = False
    rx2_port: Optional[str] = None
    rx2_connected: bool = False
    tx_port: Optional[str] = None
    tx_connected: bool = False
    tx_name: Optional[str] = None
    available_ports: list[PortInfo] = []
    session_log_file: Optional[str] = None
    packet_count: int = 0
    packet_loss: int = 0
    rx2_packet_count: int = 0
    rx2_packet_loss: int = 0
    ground_stations: list[GroundStationInfo] = []
    uplink_station_id: Optional[str] = None
    merged_packet_count: int = 0
    merged_packet_loss: int = 0


class SelectPortRequest(BaseModel):
    device: Optional[str] = None


class SelectUplinkRequest(BaseModel):
    station_id: Optional[str] = None


class FlashInfoResponse(BaseModel):
    used_bytes: int
    total_bytes: int
    record_count: int
    percent_used: float


class EraseResponse(BaseModel):
    status: str
    message: str


class StandbyModeRequest(BaseModel):
    mode: Literal["auto", "keep_on", "standby"]


class StandbyModeResponse(BaseModel):
    mode: Literal["auto", "keep_on", "standby"]
    device_reply: str


class LogFileInfo(BaseModel):
    filename: str
    size_bytes: int
    modified_at: str


class TxAfhResponse(BaseModel):
    ch: int
    freq: float
    mask: int
    active: int
    hops: int
    noise_dbm: list[float]
    raw: str


class TxRecoveryRequest(BaseModel):
    enable: bool


class TxRecoveryResponse(BaseModel):
    enabled: bool
    device_reply: str


class RxCommandRequest(BaseModel):
    command: Literal["AFH", "RECOVERY", "NORMAL"]
    station_id: Optional[str] = None


class RxCommandResponse(BaseModel):
    command: str
    sent: bool
    reply: Optional[str] = None
    replies: dict[str, Optional[str]] = {}


class LoraSetRecChRequest(BaseModel):
    ch: int
    station_id: Optional[str] = None


class LoraDumpStartRequest(BaseModel):
    start_chunk: int = 0
    station_id: Optional[str] = None


class LoraTargetRequest(BaseModel):
    station_id: Optional[str] = None


class LoraSetGsMaskRequest(BaseModel):
    mask: int
    station_id: Optional[str] = None


class GsNoiseScanResponse(BaseModel):
    stations: dict[str, list[float]]
    station_masks: dict[str, int]
    combined_mask: int


class LoraAckResponse(BaseModel):
    cmd_id: Optional[int] = None
    cmd_type: Optional[int] = None
    status: Optional[int] = None
    rec_ch: Optional[int] = None
    flash_records: Optional[int] = None
    flash_used: Optional[int] = None
    total_chunks: Optional[int] = None
    error: Optional[str] = None
    queued_reply: Optional[str] = None
    station_id: Optional[str] = None
