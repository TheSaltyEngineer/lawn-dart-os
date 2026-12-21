import asyncio
import os
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import Body, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .models import (
    EraseResponse,
    FlashInfoResponse,
    GsNoiseScanResponse,
    LogFileInfo,
    LoraAckResponse,
    LoraDumpStartRequest,
    LoraSetGsMaskRequest,
    LoraSetRecChRequest,
    LoraTargetRequest,
    RxCommandRequest,
    RxCommandResponse,
    SelectPortRequest,
    SelectUplinkRequest,
    StandbyModeRequest,
    StandbyModeResponse,
    StatusResponse,
    TxAfhResponse,
    TxRecoveryRequest,
    TxRecoveryResponse,
)
from .serial_manager import LOGS_DIR, SerialManager

serial_manager = SerialManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await serial_manager.start()
    try:
        yield
    finally:
        await serial_manager.stop()


app = FastAPI(title="Lawn Dart OS Backend", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/status", response_model=StatusResponse)
async def get_status() -> StatusResponse:
    return serial_manager.get_status()


@app.post("/api/ports/scan", response_model=StatusResponse)
async def scan_ports() -> StatusResponse:
    await asyncio.to_thread(serial_manager.scan_ports)
    return serial_manager.get_status()


@app.post("/api/ports/rx", response_model=StatusResponse)
async def select_rx_port(req: SelectPortRequest) -> StatusResponse:
    return await asyncio.to_thread(serial_manager.select_rx_port, req.device)


@app.post("/api/ports/rx2", response_model=StatusResponse)
async def select_rx2_port(req: SelectPortRequest) -> StatusResponse:
    return await asyncio.to_thread(serial_manager.select_rx2_port, req.device)


@app.post("/api/ports/gs/connect", response_model=StatusResponse)
async def connect_gs_port(req: SelectPortRequest) -> StatusResponse:
    if not req.device:
        raise HTTPException(status_code=400, detail="device is required.")
    try:
        return await asyncio.to_thread(serial_manager.connect_gs_port, req.device)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/ports/gs/disconnect", response_model=StatusResponse)
async def disconnect_gs_port(req: SelectPortRequest) -> StatusResponse:
    if not req.device:
        raise HTTPException(status_code=400, detail="device is required.")
    return await asyncio.to_thread(serial_manager.disconnect_gs_port, req.device)


@app.post("/api/ports/gs/uplink", response_model=StatusResponse)
async def select_uplink_station(req: SelectUplinkRequest) -> StatusResponse:
    try:
        return await asyncio.to_thread(serial_manager.select_uplink_station, req.station_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/ports/tx", response_model=StatusResponse)
async def select_tx_port(req: SelectPortRequest) -> StatusResponse:
    return await asyncio.to_thread(serial_manager.select_tx_port, req.device)


@app.get("/api/flash/info", response_model=FlashInfoResponse)
async def get_flash_info() -> FlashInfoResponse:
    try:
        return await asyncio.to_thread(serial_manager.get_flash_info)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/flash/dump")
async def dump_flash() -> FileResponse:
    try:
        out_path, _count = await asyncio.to_thread(serial_manager.dump_flash)
        return FileResponse(
            path=str(out_path),
            media_type="text/csv",
            filename=out_path.name,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/flash/erase", response_model=EraseResponse)
async def erase_flash() -> EraseResponse:
    try:
        await asyncio.to_thread(serial_manager.erase_flash)
        return EraseResponse(status="ok", message="Flight TX QSPI flash erased.")
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/tx/standby", response_model=StandbyModeResponse)
async def set_tx_standby(req: StandbyModeRequest) -> StandbyModeResponse:
    try:
        reply = await asyncio.to_thread(serial_manager.set_tx_standby_mode, req.mode)
        return StandbyModeResponse(mode=req.mode, device_reply=reply)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/dev/tx-afh", response_model=TxAfhResponse)
async def get_tx_afh() -> TxAfhResponse:
    try:
        return await asyncio.to_thread(serial_manager.get_tx_afh_info)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/dev/tx-recovery", response_model=TxRecoveryResponse)
async def set_tx_recovery(req: TxRecoveryRequest) -> TxRecoveryResponse:
    try:
        reply = await asyncio.to_thread(serial_manager.set_tx_recovery_mode, req.enable)
        return TxRecoveryResponse(enabled=req.enable, device_reply=reply)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/dev/rx-command", response_model=RxCommandResponse)
async def send_rx_command(req: RxCommandRequest) -> RxCommandResponse:
    try:
        reply, replies = await asyncio.to_thread(
            serial_manager.send_rx_command, req.command, req.station_id
        )
        return RxCommandResponse(command=req.command, sent=True, reply=reply, replies=replies)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/dev/gs-noise", response_model=GsNoiseScanResponse)
async def scan_gs_noise() -> GsNoiseScanResponse:
    try:
        return await asyncio.to_thread(serial_manager.scan_gs_noise)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/lora/set-gs-mask", response_model=LoraAckResponse)
async def lora_set_gs_mask(req: LoraSetGsMaskRequest) -> LoraAckResponse:
    try:
        ack = await asyncio.to_thread(
            serial_manager.lora_set_gs_mask, req.mask, req.station_id
        )
        return LoraAckResponse(**ack)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/lora/set-recovery-channel", response_model=LoraAckResponse)
async def lora_set_recovery_channel(req: LoraSetRecChRequest) -> LoraAckResponse:
    try:
        ack = await asyncio.to_thread(
            serial_manager.lora_set_recovery_channel, req.ch, req.station_id
        )
        return LoraAckResponse(**ack)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/lora/flash/info", response_model=LoraAckResponse)
async def lora_flash_info(req: Optional[LoraTargetRequest] = Body(default=None)) -> LoraAckResponse:
    try:
        station_id = req.station_id if req else None
        ack = await asyncio.to_thread(serial_manager.lora_get_flash_info, station_id)
        return LoraAckResponse(**ack)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/lora/flash/erase", response_model=LoraAckResponse)
async def lora_flash_erase(req: Optional[LoraTargetRequest] = Body(default=None)) -> LoraAckResponse:
    try:
        station_id = req.station_id if req else None
        ack = await asyncio.to_thread(serial_manager.lora_erase_flash, station_id)
        return LoraAckResponse(**ack)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/lora/flash/dump/start", response_model=LoraAckResponse)
async def lora_flash_dump_start(req: LoraDumpStartRequest) -> LoraAckResponse:
    try:
        ack = await asyncio.to_thread(
            serial_manager.lora_start_dump, req.start_chunk, req.station_id
        )
        return LoraAckResponse(**ack)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/lora/flash/dump/abort")
async def lora_flash_dump_abort(req: Optional[LoraTargetRequest] = Body(default=None)) -> dict:
    try:
        station_id = req.station_id if req else None
        reply = await asyncio.to_thread(serial_manager.lora_abort_dump, station_id)
        return {"status": "ok", "reply": reply}
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/logs", response_model=list[LogFileInfo])
async def list_logs() -> list[LogFileInfo]:
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    files: list[LogFileInfo] = []
    for p in sorted(LOGS_DIR.glob("*.csv"), key=lambda x: x.stat().st_mtime, reverse=True):
        stat = p.stat()
        files.append(
            LogFileInfo(
                filename=p.name,
                size_bytes=stat.st_size,
                modified_at=datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
            )
        )
    return files


@app.get("/api/logs/{filename}")
async def get_log_file(filename: str) -> FileResponse:
    safe_name = Path(filename).name
    target = LOGS_DIR / safe_name
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Log file not found.")
    return FileResponse(path=str(target), media_type="text/csv", filename=safe_name)


@app.websocket("/ws/telemetry")
async def telemetry_ws(websocket: WebSocket) -> None:
    await serial_manager.register_ws(websocket)
    try:
        while True:
            # Keep connection alive; ignore client messages
            await websocket.receive_text()
    except WebSocketDisconnect:
        serial_manager.unregister_ws(websocket)
    except Exception:
        serial_manager.unregister_ws(websocket)


FRONTEND_DIST = Path(
    os.environ.get("LAWNDART_FRONTEND_DIR")
    or (Path(__file__).resolve().parent.parent.parent / "frontend" / "dist")
)
if FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="frontend")
