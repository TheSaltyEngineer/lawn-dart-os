import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Download,
  FileSpreadsheet,
  HardDrive,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import type uPlot from "uplot";
import type {
  DumpProgress,
  FlashInfo,
  LogFileInfo,
  ParsedFlightCsv,
} from "../types";
import { UPlotChart, type SeriesConfig } from "./UPlotChart";

interface FlashManagerProps {
  txConnected: boolean;
  txPort: string | null;
  dumpProgress: DumpProgress | null;
}

function parseFlightCsvText(filename: string, text: string): ParsedFlightCsv {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const timesSec: number[] = [];
  const ax: number[] = [];
  const ay: number[] = [];
  const az: number[] = [];
  const gTotal: number[] = [];
  const gx: number[] = [];
  const gy: number[] = [];
  const gz: number[] = [];
  const vbat: number[] = [];

  if (lines.length < 2) {
    return {
      filename,
      timesSec,
      ax,
      ay,
      az,
      gTotal,
      gx,
      gy,
      gz,
      vbat,
      peakG: 0,
      maxGyro: 0,
      durationSec: 0,
    };
  }

  const header = lines[0].split(",").map((h) => h.trim());
  const isSessionCsv = header[0] === "received_iso";

  let t0: number | null = null;
  let peakG = 0;
  let maxGyro = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",");
    if (cols.length < 8) continue;

    // Session CSV: received_iso,pkt,ts,ax,ay,az,gx,gy,gz,vbat,rssi,snr
    // Flash CSV:   timestamp_ms,ax,ay,az,gx,gy,gz,vbat
    const tsMs = parseFloat(isSessionCsv ? cols[2] : cols[0]);
    const cAx = parseFloat(isSessionCsv ? cols[3] : cols[1]);
    const cAy = parseFloat(isSessionCsv ? cols[4] : cols[2]);
    const cAz = parseFloat(isSessionCsv ? cols[5] : cols[3]);
    const cGx = parseFloat(isSessionCsv ? cols[6] : cols[4]);
    const cGy = parseFloat(isSessionCsv ? cols[7] : cols[5]);
    const cGz = parseFloat(isSessionCsv ? cols[8] : cols[6]);
    const cVbat = parseFloat(isSessionCsv ? cols[9] : cols[7]);

    if (Number.isNaN(tsMs) || Number.isNaN(cAx)) continue;
    if (t0 === null) t0 = tsMs;

    const gMag = Math.sqrt(cAx * cAx + cAy * cAy + cAz * cAz);
    const gyroPeak = Math.max(Math.abs(cGx), Math.abs(cGy), Math.abs(cGz));
    if (gMag > peakG) peakG = gMag;
    if (gyroPeak > maxGyro) maxGyro = gyroPeak;

    timesSec.push((tsMs - t0) / 1000.0);
    ax.push(cAx);
    ay.push(cAy);
    az.push(cAz);
    gTotal.push(gMag);
    gx.push(cGx);
    gy.push(cGy);
    gz.push(cGz);
    vbat.push(Number.isNaN(cVbat) ? 0 : cVbat);
  }

  const durationSec =
    timesSec.length > 1 ? timesSec[timesSec.length - 1] - timesSec[0] : 0;

  return {
    filename,
    timesSec,
    ax,
    ay,
    az,
    gTotal,
    gx,
    gy,
    gz,
    vbat,
    peakG,
    maxGyro,
    durationSec,
  };
}

export const FlashManager: React.FC<FlashManagerProps> = ({
  txConnected,
  txPort,
  dumpProgress,
}) => {
  const [flashInfo, setFlashInfo] = useState<FlashInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [dumping, setDumping] = useState(false);
  const [erasing, setErasing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [savedLogs, setSavedLogs] = useState<LogFileInfo[]>([]);
  const [parsedLog, setParsedLog] = useState<ParsedFlightCsv | null>(null);

  const eraseDialogRef = useRef<HTMLDialogElement | null>(null);

  const fetchFlashInfo = useCallback(async () => {
    if (!txConnected) {
      setFlashInfo(null);
      return;
    }
    setLoadingInfo(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/flash/info");
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || `HTTP ${res.status}`);
      }
      const data: FlashInfo = await res.json();
      setFlashInfo(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to query flash.");
    } finally {
      setLoadingInfo(false);
    }
  }, [txConnected]);

  const fetchSavedLogs = useCallback(async () => {
    try {
      const res = await fetch("/api/logs");
      if (res.ok) {
        setSavedLogs(await res.json());
      }
    } catch {
      // Ignore transient errors
    }
  }, []);

  useEffect(() => {
    fetchFlashInfo();
  }, [fetchFlashInfo]);

  useEffect(() => {
    fetchSavedLogs();
  }, [fetchSavedLogs]);

  const handleDumpFlash = async () => {
    setDumping(true);
    setErrorMsg(null);
    setStatusMsg("Streaming 100 Hz log from QSPI flash...");
    try {
      const res = await fetch("/api/flash/dump", { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") || "";
      const match = disposition.match(/filename="?([^"]+)"?/);
      const filename = match ? match[1] : `flight_full_${Date.now()}.csv`;

      // Trigger browser file download
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      // Also load into the post-flight log viewer immediately
      const text = await blob.text();
      setParsedLog(parseFlightCsvText(filename, text));
      setStatusMsg(`Downloaded ${filename}`);
      await fetchSavedLogs();
      await fetchFlashInfo();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Flash dump failed.");
      setStatusMsg(null);
    } finally {
      setDumping(false);
    }
  };

  const handleEraseConfirmed = async () => {
    eraseDialogRef.current?.close();
    setErasing(true);
    setErrorMsg(null);
    setStatusMsg("Erasing 2MB QSPI flash (this takes a few seconds)...");
    try {
      const res = await fetch("/api/flash/erase", { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || `HTTP ${res.status}`);
      }
      setStatusMsg("Flight TX QSPI flash erased.");
      await fetchFlashInfo();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Erase failed.");
      setStatusMsg(null);
    } finally {
      setErasing(false);
    }
  };

  const handleLoadServerLog = async (filename: string) => {
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/logs/${encodeURIComponent(filename)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      setParsedLog(parseFlightCsvText(filename, text));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load log.");
    }
  };

  const handleLocalFileUpload = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setParsedLog(parseFlightCsvText(file.name, text));
  };

  const accelSeries: SeriesConfig[] = useMemo(
    () => [
      { label: "|G| Total", stroke: "#facc15", width: 2.2 },
      { label: "Ax (g)", stroke: "#38bdf8", width: 1.5 },
      { label: "Ay (g)", stroke: "#34d399", width: 1.5 },
      { label: "Az (g)", stroke: "#f472b6", width: 1.5 },
    ],
    []
  );

  const gyroSeries: SeriesConfig[] = useMemo(
    () => [
      { label: "Gx (dps)", stroke: "#fb923c", width: 1.6 },
      { label: "Gy (dps)", stroke: "#a78bfa", width: 1.6 },
      { label: "Gz (dps)", stroke: "#2dd4bf", width: 1.6 },
    ],
    []
  );

  const accelPlotData = useMemo<uPlot.AlignedData>(() => {
    if (!parsedLog) return [[], [], [], [], []];
    return [
      parsedLog.timesSec,
      parsedLog.gTotal,
      parsedLog.ax,
      parsedLog.ay,
      parsedLog.az,
    ];
  }, [parsedLog]);

  const gyroPlotData = useMemo<uPlot.AlignedData>(() => {
    if (!parsedLog) return [[], [], [], []];
    return [parsedLog.timesSec, parsedLog.gx, parsedLog.gy, parsedLog.gz];
  }, [parsedLog]);

  return (
    <div className="space-y-4">
      {/* Onboard Flash Card */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <HardDrive className="h-5 w-5 text-cyan-400" />
            <div>
              <h2 className="font-mono text-sm font-semibold uppercase tracking-wider text-slate-100">
                Flight TX Onboard QSPI Flash (2 MB)
              </h2>
              <p className="font-mono text-xs text-slate-400">
                {txConnected
                  ? `Connected via USB: ${txPort}`
                  : "Plug Flight Computer into MacBook via USB-C to dump or erase 100 Hz flash logs."}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={fetchFlashInfo}
            disabled={!txConnected || loadingInfo}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40 disabled:opacity-40"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingInfo ? "animate-spin" : ""}`}
            />
            REFRESH INFO
          </button>
        </div>

        {/* Usage Bar */}
        <div className="mt-4 rounded-lg border border-slate-800 bg-[#0B0F19] p-4">
          <div className="mb-2 flex items-center justify-between font-mono text-xs">
            <span className="text-slate-400">
              STORAGE USED:{" "}
              <strong className="text-slate-100 tabular-nums">
                {flashInfo
                  ? `${(flashInfo.used_bytes / 1024).toFixed(1)} KB / ${(
                      flashInfo.total_bytes / 1024
                    ).toFixed(0)} KB (${flashInfo.percent_used.toFixed(1)}%)`
                  : "-- / --"}
              </strong>
            </span>
            <span className="text-slate-400">
              RECORDS (100 Hz):{" "}
              <strong className="text-cyan-300 tabular-nums">
                {flashInfo ? flashInfo.record_count.toLocaleString() : "--"}
              </strong>
            </span>
          </div>
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-emerald-400 transition-all duration-300"
              style={{ width: `${flashInfo?.percent_used ?? 0}%` }}
            />
          </div>
        </div>

        {/* Dump Progress */}
        {dumping && dumpProgress && (
          <div className="mt-3 rounded-lg border border-cyan-500/30 bg-cyan-500/10 p-3">
            <div className="mb-1 flex justify-between font-mono text-xs text-cyan-300">
              <span>
                DOWNLOADING: {dumpProgress.records_read.toLocaleString()} /{" "}
                {dumpProgress.total_records.toLocaleString()} records
              </span>
              <span className="tabular-nums">{dumpProgress.percent}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-cyan-400 transition-all"
                style={{ width: `${dumpProgress.percent}%` }}
              />
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-xs text-rose-300">
            ERROR: {errorMsg}
          </div>
        )}

        {statusMsg && !errorMsg && (
          <div className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 font-mono text-xs text-emerald-300">
            {statusMsg}
          </div>
        )}

        {/* Action Buttons */}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleDumpFlash}
            disabled={!txConnected || dumping || erasing}
            className="inline-flex items-center gap-2 rounded-lg bg-cyan-500 px-4 py-2 font-mono text-xs font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Download className="h-4 w-4" />
            {dumping ? "DUMPING 100HZ LOG..." : "Download 100Hz Flight Log (CSV)"}
          </button>

          <button
            type="button"
            onClick={() => eraseDialogRef.current?.showModal()}
            disabled={!txConnected || dumping || erasing}
            className="inline-flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 font-mono text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Trash2 className="h-4 w-4" />
            {erasing ? "ERASING..." : "Erase Flight Flash"}
          </button>
        </div>
      </section>

      {/* Erase Confirmation Modal (<dialog>) */}
      <dialog
        ref={eraseDialogRef}
        onClick={(e) => {
          if (e.target === eraseDialogRef.current) {
            eraseDialogRef.current?.close();
          }
        }}
        className="w-full max-w-md rounded-xl border border-slate-700 bg-[#111827] p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-rose-500/15 p-2 text-rose-400">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div>
            <h3 className="font-mono text-sm font-bold text-slate-100">
              CONFIRM QSPI FLASH ERASE
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              This will permanently wipe all 100 Hz flight telemetry stored on
              the Flight TX onboard 2 MB QSPI flash. Make sure you have
              downloaded the CSV log first.
            </p>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => eraseDialogRef.current?.close()}
            className="rounded-lg border border-slate-700 px-3 py-1.5 font-mono text-xs text-slate-300 hover:bg-slate-800"
          >
            CANCEL
          </button>
          <button
            type="button"
            onClick={handleEraseConfirmed}
            className="rounded-lg bg-rose-600 px-3 py-1.5 font-mono text-xs font-semibold text-white hover:bg-rose-500"
          >
            YES, ERASE FLASH
          </button>
        </div>
      </dialog>

      {/* Post-Flight Log Viewer */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5 text-cyan-400" />
            <h2 className="font-mono text-sm font-semibold uppercase tracking-wider text-slate-100">
              Post-Flight Log Viewer
            </h2>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40">
            <Upload className="h-3.5 w-3.5" />
            LOAD LOCAL CSV
            <input
              type="file"
              accept=".csv"
              onChange={handleLocalFileUpload}
              className="hidden"
            />
          </label>
        </div>

        {/* Saved Server Logs */}
        {savedLogs.length > 0 && (
          <div className="mb-4 flex flex-wrap gap-2">
            {savedLogs.slice(0, 8).map((log) => (
              <button
                key={log.filename}
                type="button"
                onClick={() => handleLoadServerLog(log.filename)}
                className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] transition ${
                  parsedLog?.filename === log.filename
                    ? "border-cyan-500/60 bg-cyan-500/15 text-cyan-300"
                    : "border-slate-800 bg-[#0B0F19] text-slate-300 hover:border-slate-700"
                }`}
              >
                {log.filename} ({(log.size_bytes / 1024).toFixed(1)} KB)
              </button>
            ))}
          </div>
        )}

        {parsedLog ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
                <div className="font-mono text-[10px] text-slate-500">
                  FILE
                </div>
                <div className="truncate font-mono text-xs font-semibold text-slate-200">
                  {parsedLog.filename}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
                <div className="font-mono text-[10px] text-slate-500">
                  DURATION / SAMPLES
                </div>
                <div className="font-mono text-xs font-semibold tabular-nums text-slate-200">
                  {parsedLog.durationSec.toFixed(2)}s /{" "}
                  {parsedLog.timesSec.length.toLocaleString()}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
                <div className="font-mono text-[10px] text-slate-500">
                  PEAK G-FORCE
                </div>
                <div className="font-mono text-xs font-semibold tabular-nums text-amber-300">
                  {parsedLog.peakG.toFixed(2)} g
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
                <div className="font-mono text-[10px] text-slate-500">
                  PEAK ANGULAR RATE
                </div>
                <div className="font-mono text-xs font-semibold tabular-nums text-purple-300">
                  {parsedLog.maxGyro.toFixed(1)} deg/s
                </div>
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
              <div className="mb-1 font-mono text-[11px] font-semibold text-slate-400">
                ACCELERATION &amp; TOTAL G-FORCE (g)
              </div>
              <UPlotChart
                data={accelPlotData}
                series={accelSeries}
                height={240}
                xIsSecondsRelative={false}
              />
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
              <div className="mb-1 font-mono text-[11px] font-semibold text-slate-400">
                ANGULAR VELOCITY (deg/s)
              </div>
              <UPlotChart
                data={gyroPlotData}
                series={gyroSeries}
                height={210}
                xIsSecondsRelative={false}
              />
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-slate-800 bg-[#0B0F19]/60 py-10 text-center font-mono text-xs text-slate-500">
            Select a saved log above, dump from Flight TX, or load a local CSV
            to inspect the full 100 Hz flight curve.
          </div>
        )}
      </section>
    </div>
  );
};
