from typing import Literal, Optional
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


class PortInfo(BaseModel):
    device: str
    description: str
    role: Literal["ground_rx", "flight_tx", "unknown"] = "unknown"


class StatusResponse(BaseModel):
    rx_port: Optional[str] = None
    rx_connected: bool = False
    rx2_port: Optional[str] = None
    rx2_connected: bool = False
    tx_port: Optional[str] = None
    tx_connected: bool = False
    available_ports: list[PortInfo] = []
    session_log_file: Optional[str] = None
    packet_count: int = 0
    packet_loss: int = 0
    rx2_packet_count: int = 0
    rx2_packet_loss: int = 0


class SelectPortRequest(BaseModel):
    device: Optional[str] = None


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
