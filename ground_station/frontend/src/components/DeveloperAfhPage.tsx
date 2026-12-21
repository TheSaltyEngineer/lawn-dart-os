import React, { useMemo, useState } from "react";
import {
  Activity,
  Download,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Terminal,
  Trash2,
  Waves,
} from "lucide-react";
import type {
  AfhLiveData,
  AntennaCompareData,
  LoraAckEvent,
  LoraDumpState,
  RxAfhStatus,
  SystemStatus,
  TxAfhInfo,
} from "../types";
import { AntennaCompare } from "./AntennaCompare";

interface DeveloperAfhPageProps {
  status: SystemStatus;
  afhData: AfhLiveData;
  stationAfhMap: Record<string, AfhLiveData>;
  rxAfhStatus: RxAfhStatus | null;
  rxAfhStatuses: Record<string, RxAfhStatus>;
  latestRecCh: number | null;
  latestArmed: boolean;
  lastLoraAck: LoraAckEvent | null;
  loraDumpState: LoraDumpState;
  antennaData: AntennaCompareData;
  compareSlotA: string | null;
  compareSlotB: string | null;
  onSelectCompareA: (stationId: string | null) => void;
  onSelectCompareB: (stationId: string | null) => void;
  onSelectUplink: (stationId: string | null) => void;
  onSelectRx1: (device: string | null) => void;
  onSelectRx2: (device: string | null) => void;
  onResetAntenna: () => void;
  onReset: () => void;
}

const RSSI_MIN_DBM = -130;
const RSSI_MAX_DBM = -20;
const BLACKLIST_THRESHOLD_DBM = -88;

function rssiToPercent(rssi: number): number {
  const clamped = Math.max(RSSI_MIN_DBM, Math.min(RSSI_MAX_DBM, rssi));
  return ((clamped - RSSI_MIN_DBM) / (RSSI_MAX_DBM - RSSI_MIN_DBM)) * 100;
}

function rssiTierColor(rssi: number | null): {
  bar: string;
  text: string;
} {
  if (rssi === null) {
    return {
      bar: "bg-slate-700/50",
      text: "text-slate-400",
    };
  }
  if (rssi >= -65) {
    return {
      bar: "bg-emerald-500",
      text: "text-emerald-400",
    };
  }
  if (rssi >= -85) {
    return {
      bar: "bg-cyan-500",
      text: "text-cyan-400",
    };
  }
  if (rssi >= -100) {
    return {
      bar: "bg-amber-500",
      text: "text-amber-400",
    };
  }
  return {
    bar: "bg-rose-500",
    text: "text-rose-400",
  };
}

function formatHexMask(mask: number): string {
  return `0x${(mask & 0xffff).toString(16).toUpperCase().padStart(4, "0")}`;
}

export const DeveloperAfhPage: React.FC<DeveloperAfhPageProps> = ({
  status,
  afhData,
  stationAfhMap,
  rxAfhStatus,
  rxAfhStatuses,
  latestRecCh,
  latestArmed,
  lastLoraAck,
  loraDumpState,
  antennaData,
  compareSlotA,
  compareSlotB,
  onSelectCompareA,
  onSelectCompareB,
  onSelectUplink,
  onSelectRx1,
  onSelectRx2,
  onResetAntenna,
  onReset,
}) => {
  const [txAfh, setTxAfh] = useState<TxAfhInfo | null>(null);
  const [devMessage, setDevMessage] = useState<string | null>(null);
  const [devError, setDevError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [selectedRecCh, setSelectedRecCh] = useState<number>(8);
  const [confirmErase, setConfirmErase] = useState(false);
  const [afhScope, setAfhScope] = useState<string>("ALL");

  const usbStations = useMemo(
    () =>
      status.ground_stations.filter(
        (g) => g.transport === "usb" && g.connected
      ),
    [status.ground_stations]
  );

  const rxUsbConnected = usbStations.length > 0;

  const activeSourceAfh: AfhLiveData = useMemo(() => {
    if (afhScope === "ALL") return afhData;
    return stationAfhMap[afhScope] ?? afhData;
  }, [afhScope, afhData, stationAfhMap]);

  // Snapshot frozen view when paused so user can inspect spectrum bars & KPIs
  const [frozenData, setFrozenData] = useState<AfhLiveData | null>(null);
  const viewData = paused && frozenData ? frozenData : activeSourceAfh;

  const togglePause = () => {
    if (!paused) {
      setFrozenData(activeSourceAfh);
      setPaused(true);
    } else {
      setPaused(false);
      setFrozenData(null);
    }
  };

  const strongestChannel = useMemo(() => {
    let best: (typeof viewData.channels)[number] | null = null;
    for (const c of viewData.channels) {
      if (c.avgRssi === null) continue;
      if (!best || (best.avgRssi ?? -999) < c.avgRssi) best = c;
    }
    return best;
  }, [viewData.channels]);

  const weakestChannel = useMemo(() => {
    let worst: (typeof viewData.channels)[number] | null = null;
    for (const c of viewData.channels) {
      if (c.avgRssi === null) continue;
      if (!worst || (worst.avgRssi ?? 999) > c.avgRssi) worst = c;
    }
    return worst;
  }, [viewData.channels]);

  const handleRxCommand = async (
    command: "AFH" | "RECOVERY" | "NORMAL",
    stationId: string | null = "ALL"
  ) => {
    const key = `rx_${command}_${stationId ?? "ALL"}`;
    setBusyAction(key);
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/dev/rx-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command, station_id: stationId }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || `RX command ${command} failed`);
      }
      setDevMessage(
        body.reply
          ? `RX reply (${stationId ?? "ALL"}): ${body.reply}`
          : `Sent ${command} to ${stationId ?? "ALL"}.`
      );
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePollTxNoise = async () => {
    setBusyAction("tx_afh");
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/dev/tx-afh");
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || "Failed to poll Flight TX AFH status");
      }
      setTxAfh(body as TxAfhInfo);
      setDevMessage(`TX reply: ${body.raw}`);
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleTxRecovery = async (enable: boolean) => {
    setBusyAction(enable ? "tx_rec_on" : "tx_rec_off");
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/dev/tx-recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enable }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || "Failed to toggle Flight TX recovery mode");
      }
      setDevMessage(`TX reply: ${body.device_reply}`);
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const formatAckSummary = (ack: LoraAckEvent): string => {
    const statusMap: Record<number, string> = {
      0: "ACK_OK",
      1: "BLOCKED (IN FLIGHT)",
      2: "BAD ARG",
      3: "NO FLASH",
      4: "ERASING FLASH",
      255: "TIMEOUT",
    };
    const stText =
      ack.status !== undefined && ack.status !== null
        ? (statusMap[ack.status] ?? `STATUS_${ack.status}`)
        : "ACK";
    const parts = [stText];
    if (ack.rec_ch !== undefined && ack.rec_ch !== null) {
      parts.push(`rec_ch=CH ${ack.rec_ch}`);
    }
    if (ack.flash_records !== undefined && ack.flash_records !== null) {
      parts.push(`records=${ack.flash_records.toLocaleString()}`);
    }
    if (ack.total_chunks !== undefined && ack.total_chunks !== null) {
      parts.push(`chunks=${ack.total_chunks}`);
    }
    return parts.join(" · ");
  };

  const handleScanAndSyncGsMask = async () => {
    setBusyAction("gs_noise_sync");
    setDevError(null);
    setDevMessage(null);
    try {
      const scanRes = await fetch("/api/dev/gs-noise", { method: "POST" });
      const scanBody = await scanRes.json();
      if (!scanRes.ok) {
        throw new Error(scanBody.detail || "Ground noise scan failed");
      }
      const mask: number = scanBody.combined_mask;
      const syncRes = await fetch("/api/lora/set-gs-mask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mask,
          station_id: status.uplink_station_id ?? undefined,
        }),
      });
      const syncBody = await syncRes.json();
      if (!syncRes.ok) {
        throw new Error(syncBody.detail || "Failed to sync ground mask to TX");
      }
      setDevMessage(
        `Synced combined GS mask ${formatHexMask(mask)} (${Object.keys(scanBody.stations || {}).join(", ")}) -> ${formatAckSummary(syncBody)}`
      );
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSetRecoveryCh = async (ch: number) => {
    setBusyAction("lora_rec_ch");
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/lora/set-recovery-channel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ch,
          station_id: status.uplink_station_id ?? undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.detail || "Failed to set recovery channel");
      setSelectedRecCh(ch);
      setDevMessage(`LoRa Uplink: ${formatAckSummary(body)}`);
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoraFlashInfo = async () => {
    setBusyAction("lora_info");
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/lora/flash/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          station_id: status.uplink_station_id ?? undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.detail || "Failed to query remote flash");
      setDevMessage(`LoRa Flash Info: ${formatAckSummary(body)}`);
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoraFlashErase = async () => {
    if (!confirmErase) {
      setConfirmErase(true);
      window.setTimeout(() => setConfirmErase(false), 5000);
      return;
    }
    setConfirmErase(false);
    setBusyAction("lora_erase");
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/lora/flash/erase", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          station_id: status.uplink_station_id ?? undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.detail || "Failed to erase remote flash");
      setDevMessage(`LoRa Flash Erase: ${formatAckSummary(body)}`);
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoraDumpStart = async () => {
    setBusyAction("lora_dump");
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/lora/flash/dump/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          start_chunk: 0,
          station_id: status.uplink_station_id ?? undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.detail || "Failed to start LoRa dump");
      setDevMessage(`LoRa Dump: ${formatAckSummary(body)}`);
    } catch (err) {
      setDevError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoraDumpAbort = async () => {
    setBusyAction("lora_abort");
    try {
      await fetch("/api/lora/flash/dump/abort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          station_id: status.uplink_station_id ?? undefined,
        }),
      });
      setDevMessage("Requested LoRa flash dump abort.");
    } finally {
      setBusyAction(null);
    }
  };

  const blacklistLineBottomPct = rssiToPercent(BLACKLIST_THRESHOLD_DBM);

  return (
    <div className="space-y-4">
      {/* Header & Summary KPIs */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Terminal className="h-5 w-5 text-cyan-400" />
            <div>
              <h2 className="font-mono text-sm font-semibold uppercase tracking-wider text-slate-100">
                Developer — AFH Spectrum &amp; Hop Diagnostics
              </h2>
              <p className="font-mono text-xs text-slate-400">
                16-channel US 902–928 MHz ISM adaptive frequency hopping monitor
                (stride-7 sequence, SF7/500 kHz 25 Hz, adaptive 5-sample median noise floor)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* AFH Scope Selector (Merged vs Per-Station) */}
            <div className="flex items-center rounded-lg border border-slate-800 bg-[#0B0F19] p-0.5 font-mono text-[10px]">
              <button
                type="button"
                onClick={() => setAfhScope("ALL")}
                className={`rounded px-2 py-1 font-semibold transition ${
                  afhScope === "ALL"
                    ? "bg-cyan-500/20 text-cyan-300"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                ALL (MERGED)
              </button>
              {status.ground_stations.map((gs) => (
                <button
                  key={gs.station_id}
                  type="button"
                  onClick={() => setAfhScope(gs.station_id)}
                  className={`rounded px-2 py-1 font-semibold transition ${
                    afhScope === gs.station_id
                      ? "bg-emerald-500/20 text-emerald-300"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {gs.name}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={togglePause}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40"
            >
              {paused ? (
                <>
                  <Play className="h-3.5 w-3.5 text-emerald-400" />
                  RESUME
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5 text-amber-400" />
                  PAUSE
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onReset}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              RESET STATS
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="font-mono text-[10px] uppercase text-slate-400">
              Active PHY / Mode
            </div>
            <div className="mt-1 font-mono text-sm font-bold text-cyan-300">
              {viewData.currentMode === "RECOVERY"
                ? "RECOVERY"
                : "AFH ACTIVE"}
            </div>
            <div className="font-mono text-[10px] text-slate-500">
              {viewData.currentMode === "RECOVERY"
                ? "SF10 / 125 kHz"
                : "SF7 / 500 kHz"}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="font-mono text-[10px] uppercase text-slate-400">
              Current Hop
            </div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-emerald-400">
              {viewData.currentCh !== null && viewData.currentFreqMhz !== null
                ? `CH ${viewData.currentCh} · ${viewData.currentFreqMhz.toFixed(1)}`
                : "Waiting…"}
            </div>
            <div className="font-mono text-[10px] text-slate-500">MHz</div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="font-mono text-[10px] uppercase text-slate-400">
              Active Channels
            </div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-slate-100">
              {viewData.activeCount} / 16
            </div>
            <div className="font-mono text-[10px] tabular-nums text-slate-400">
              Mask {formatHexMask(viewData.currentMask)}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="font-mono text-[10px] uppercase text-slate-400">
              Hop Rate / Total
            </div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-cyan-300">
              {viewData.hopRateHz.toFixed(1)} Hz
            </div>
            <div className="font-mono text-[10px] tabular-nums text-slate-500">
              {viewData.totalHops.toLocaleString()} hops
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="font-mono text-[10px] uppercase text-slate-400">
              Strongest Ch
            </div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-emerald-400">
              {strongestChannel && strongestChannel.avgRssi !== null
                ? `CH ${strongestChannel.ch} (${strongestChannel.avgRssi.toFixed(1)})`
                : "--"}
            </div>
            <div className="font-mono text-[10px] text-slate-500">
              {strongestChannel
                ? `${strongestChannel.freqMhz.toFixed(1)} MHz avg dBm`
                : "No packets"}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="font-mono text-[10px] uppercase text-slate-400">
              Weakest Ch
            </div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-amber-400">
              {weakestChannel && weakestChannel.avgRssi !== null
                ? `CH ${weakestChannel.ch} (${weakestChannel.avgRssi.toFixed(1)})`
                : "--"}
            </div>
            <div className="font-mono text-[10px] text-slate-500">
              {weakestChannel
                ? `${weakestChannel.freqMhz.toFixed(1)} MHz avg dBm`
                : "No packets"}
            </div>
          </div>
        </div>

        {/* Hardware Diagnostic Controls */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
          <span className="font-mono text-[10px] uppercase tracking-wider text-slate-400">
            GS Fleet Controls:
          </span>
          <button
            type="button"
            disabled={!rxUsbConnected || busyAction !== null}
            onClick={() => handleRxCommand("AFH", "ALL")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition hover:border-cyan-500/40 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw
              className={`h-3 w-3 ${busyAction === "rx_AFH_ALL" ? "animate-spin" : ""}`}
            />
            POLL ALL GS
          </button>
          <button
            type="button"
            disabled={!rxUsbConnected || busyAction !== null}
            onClick={() => handleRxCommand("RECOVERY", "ALL")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-mono text-[11px] text-amber-300 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ShieldAlert className="h-3 w-3" />
            ALL RECOVERY HUNT
          </button>
          <button
            type="button"
            disabled={!rxUsbConnected || busyAction !== null}
            onClick={() => handleRxCommand("NORMAL", "ALL")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition hover:border-cyan-500/40 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Radio className="h-3 w-3" />
            ALL NORMAL
          </button>

          <span className="ml-2 font-mono text-[10px] uppercase tracking-wider text-slate-400">
            TX USB Controls:
          </span>
          <button
            type="button"
            disabled={!status.tx_connected || busyAction !== null}
            onClick={handlePollTxNoise}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 font-mono text-[11px] text-cyan-300 transition hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Waves
              className={`h-3 w-3 ${busyAction === "tx_afh" ? "animate-spin" : ""}`}
            />
            POLL TX NOISE
          </button>
          <button
            type="button"
            disabled={!status.tx_connected || busyAction !== null}
            onClick={() => handleTxRecovery(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-mono text-[11px] text-amber-300 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            TEST RECOVERY
          </button>
          <button
            type="button"
            disabled={!status.tx_connected || busyAction !== null}
            onClick={() => handleTxRecovery(false)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] text-emerald-300 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            TX WAKE
          </button>
        </div>

        {(devMessage || devError || rxAfhStatus) && (
          <div className="mt-3 space-y-2">
            {devError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-xs text-rose-300">
                {devError}
              </div>
            )}
            {devMessage && (
              <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-3 py-2 font-mono text-xs text-cyan-200">
                {devMessage}
              </div>
            )}
            {status.ground_stations.length > 0 && (
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2 lg:grid-cols-3">
                {status.ground_stations.map((gs) => {
                  const st = rxAfhStatuses[gs.station_id] ?? gs.afh_status;
                  return (
                    <div
                      key={gs.station_id}
                      className="rounded-lg border border-slate-800 bg-[#0B0F19] px-3 py-2 font-mono text-[11px] tabular-nums text-slate-300"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <Radio className="h-3.5 w-3.5 text-emerald-400" />
                          <span className="font-bold text-slate-100">
                            {gs.name}
                          </span>
                          <span className="text-[10px] uppercase text-slate-500">
                            {gs.transport}
                          </span>
                          <span className="text-[10px] text-slate-500">
                            {gs.device.replace("/dev/", "")}
                          </span>
                        </div>
                        {gs.transport === "usb" && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => handleRxCommand("AFH", gs.station_id)}
                              className="rounded border border-slate-700 bg-slate-800/70 px-1.5 py-0.5 text-[9px] text-slate-200 hover:border-cyan-500/40 disabled:opacity-40"
                            >
                              AFH
                            </button>
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => handleRxCommand("RECOVERY", gs.station_id)}
                              className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[9px] text-amber-300 hover:bg-amber-500/20 disabled:opacity-40"
                            >
                              REC
                            </button>
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => handleRxCommand("NORMAL", gs.station_id)}
                              className="rounded border border-slate-700 bg-slate-800/70 px-1.5 py-0.5 text-[9px] text-slate-200 hover:border-cyan-500/40 disabled:opacity-40"
                            >
                              NORM
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-slate-400">
                        <span>
                          RSSI:{" "}
                          <strong className="text-sky-400">
                            {gs.latest_rssi !== null
                              ? `${gs.latest_rssi.toFixed(1)} dBm`
                              : "--"}
                          </strong>
                        </span>
                        <span>
                          SNR:{" "}
                          <strong className="text-emerald-400">
                            {gs.latest_snr !== null
                              ? `${gs.latest_snr.toFixed(1)} dB`
                              : "--"}
                          </strong>
                        </span>
                        <span>
                          RX/LOSS:{" "}
                          <strong className="text-slate-200">
                            {gs.packet_count}/{gs.packet_loss}
                          </strong>
                        </span>
                      </div>
                      {st && (
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-slate-400">
                          <span className="text-cyan-300">{st.state}</span>
                          <span>{st.phy}</span>
                          <span>
                            CH {st.ch} ({st.freq.toFixed(1)} MHz)
                          </span>
                          <span>{formatHexMask(st.mask)}</span>
                          <span>Loss: {st.losses}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {status.ground_stations.length === 0 && rxAfhStatus && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-slate-800 bg-[#0B0F19] px-3 py-2 font-mono text-[11px] tabular-nums text-slate-300">
                <span className="font-semibold text-cyan-300">
                  RX STATE: {rxAfhStatus.state}
                </span>
                <span>PHY: {rxAfhStatus.phy}</span>
                <span>
                  CH {rxAfhStatus.ch} ({rxAfhStatus.freq.toFixed(1)} MHz)
                </span>
                <span>Mask: {formatHexMask(rxAfhStatus.mask)}</span>
                <span>Active: {rxAfhStatus.active}/16</span>
                <span>Missed: {rxAfhStatus.missed}</span>
                <span>Losses: {rxAfhStatus.losses}</span>
                <span>Hops: {rxAfhStatus.hops}</span>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Bidirectional LoRa Control (Ground -> Rocket over RF) */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-emerald-400" />
            <h3 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-200">
              Bidirectional LoRa Control (Ground &rarr; Rocket)
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
            <label className="flex items-center gap-1.5 rounded border border-slate-700 bg-[#0B0F19] px-2 py-0.5 text-slate-300">
              <span>UPLINK:</span>
              <select
                aria-label="Uplink Ground Station"
                value={status.uplink_station_id ?? "AUTO"}
                onChange={(e) =>
                  onSelectUplink(
                    e.target.value === "AUTO" ? null : e.target.value
                  )
                }
                className="bg-transparent font-mono text-[10px] font-semibold text-cyan-300 focus:outline-none"
              >
                <option value="AUTO" className="bg-slate-900">
                  Auto (Best RSSI)
                </option>
                {usbStations.map((gs) => (
                  <option
                    key={gs.station_id}
                    value={gs.station_id}
                    className="bg-slate-900"
                  >
                    {gs.name}
                  </option>
                ))}
              </select>
            </label>
            <span className="rounded border border-slate-700 bg-[#0B0F19] px-2 py-0.5 text-slate-300">
              TX REC CH:{" "}
              <strong className="text-cyan-300">
                {latestRecCh !== null
                  ? `CH ${latestRecCh} (${viewData.channels[latestRecCh]?.freqMhz.toFixed(1) ?? "?"} MHz)`
                  : "--"}
              </strong>
            </span>
            <span
              className={`rounded border px-2 py-0.5 font-semibold ${
                latestArmed
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-300"
                  : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
              }`}
            >
              {latestArmed ? "IN-FLIGHT (LOCKED)" : "PAD / IDLE (READY)"}
            </span>
          </div>
        </div>

        <p className="mb-3 font-mono text-[11px] text-slate-400">
          Commands transmit during the rocket&apos;s idle pad, Standby, or Recovery
          receive windows (zero in-flight RX overhead).
        </p>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {/* Best Recovery Channel Feedback */}
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Recovery Channel Uplink
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Preferred Recovery Channel"
                value={selectedRecCh}
                onChange={(e) => setSelectedRecCh(Number(e.target.value))}
                className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-200 focus:outline-none"
              >
                {viewData.channels.map((c) => (
                  <option key={c.ch} value={c.ch}>
                    CH {c.ch} — {c.freqMhz.toFixed(1)} MHz
                    {c.avgRssi !== null ? ` (${c.avgRssi.toFixed(1)} dBm)` : ""}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!rxUsbConnected || busyAction !== null}
                onClick={() => handleSetRecoveryCh(selectedRecCh)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-1.5 font-mono text-xs font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                SEND CH
              </button>
              <button
                type="button"
                disabled={!rxUsbConnected || !strongestChannel || busyAction !== null}
                onClick={() =>
                  strongestChannel && handleSetRecoveryCh(strongestChannel.ch)
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 font-mono text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                USE STRONGEST
                {strongestChannel ? ` (C${strongestChannel.ch})` : ""}
              </button>
              <button
                type="button"
                disabled={!rxUsbConnected || busyAction !== null}
                onClick={handleScanAndSyncGsMask}
                className="inline-flex items-center gap-1.5 rounded-lg border border-purple-500/40 bg-purple-500/10 px-3 py-1.5 font-mono text-xs font-semibold text-purple-300 transition hover:bg-purple-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Waves
                  className={`h-3.5 w-3.5 ${busyAction === "gs_noise_sync" ? "animate-spin" : ""}`}
                />
                SCAN GS NOISE &amp; SYNC MASK
              </button>
            </div>
          </div>

          {/* Wireless Flash Control over LoRa */}
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-3">
            <div className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Remote QSPI Flash (Over LoRa)
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!rxUsbConnected || busyAction !== null || loraDumpState.active}
                onClick={handleLoraFlashInfo}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40 disabled:cursor-not-allowed disabled:opacity-40"
              >
                FLASH INFO
              </button>
              <button
                type="button"
                disabled={
                  !rxUsbConnected ||
                  busyAction !== null ||
                  loraDumpState.active ||
                  latestArmed
                }
                onClick={handleLoraDumpStart}
                className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1.5 font-mono text-xs font-semibold text-cyan-300 transition hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" />
                DUMP OVER LORA
              </button>
              {loraDumpState.active && (
                <button
                  type="button"
                  onClick={handleLoraDumpAbort}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 font-mono text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20"
                >
                  ABORT
                </button>
              )}
              <button
                type="button"
                disabled={
                  !rxUsbConnected ||
                  busyAction !== null ||
                  loraDumpState.active ||
                  latestArmed
                }
                onClick={handleLoraFlashErase}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  confirmErase
                    ? "border-rose-500 bg-rose-600 text-white"
                    : "border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
                }`}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {confirmErase ? "CLICK TO CONFIRM ERASE" : "ERASE FLASH"}
              </button>
            </div>
          </div>
        </div>

        {(loraDumpState.active || loraDumpState.completed || lastLoraAck) && (
          <div className="mt-3 space-y-2">
            {(loraDumpState.active || loraDumpState.completed) && (
              <div className="rounded-lg border border-slate-800 bg-[#0B0F19] px-3 py-2 font-mono text-xs">
                <div className="mb-1 flex items-center justify-between text-[11px] tabular-nums text-slate-300">
                  <span>
                    {loraDumpState.active
                      ? `Downloading over LoRa… (${loraDumpState.recordsRead.toLocaleString()} records)`
                      : loraDumpState.aborted
                        ? `LoRa dump aborted (${loraDumpState.recordsRead.toLocaleString()} records saved)`
                        : `LoRa dump complete (${loraDumpState.recordsRead.toLocaleString()} records)`}
                  </span>
                  <span className="font-semibold text-cyan-300">
                    {loraDumpState.percent.toFixed(1)}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full transition-all duration-150 ${
                      loraDumpState.aborted ? "bg-amber-500" : "bg-cyan-500"
                    }`}
                    style={{ width: `${Math.max(2, loraDumpState.percent)}%` }}
                  />
                </div>
                {loraDumpState.filename && (
                  <div className="mt-1 text-[10px] text-slate-400">
                    Saved to: backend/logs/{loraDumpState.filename}
                  </div>
                )}
              </div>
            )}
            {lastLoraAck && (
              <div className="rounded-lg border border-slate-800 bg-[#0B0F19] px-3 py-1.5 font-mono text-[11px] tabular-nums text-slate-300">
                Last LoRa ACK: <span className="text-cyan-300">{formatAckSummary(lastLoraAck)}</span>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 16-Channel Spectrum Strength Analyzer */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-cyan-400" />
            <h3 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-200">
              16-Channel Signal Strength (903.0 – 925.5 MHz)
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-slate-400">
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" />
              &ge;-65 dBm
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm bg-cyan-500" />
              -65 to -85
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm bg-amber-500" />
              -85 to -100
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm bg-rose-500" />
              &lt;-100
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block w-3 border-t border-dashed border-rose-400" />
              -88 dBm Blacklist
            </span>
            {txAfh && (
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-1.5 w-3 rounded-sm bg-purple-400/80" />
                TX Noise Floor
              </span>
            )}
          </div>
        </div>

        <div className="overflow-x-auto pb-1">
          <div className="relative grid min-w-[740px] grid-cols-16 gap-1.5 rounded-lg border border-slate-800 bg-[#070B14] px-3 pb-3 pt-4">
            {/* Horizontal -88 dBm blacklist reference line */}
            <div
              className="pointer-events-none absolute left-3 right-3 border-t border-dashed border-rose-400/70"
              style={{
                bottom: `calc(3.85rem + ${blacklistLineBottomPct * 0.01} * 11rem)`,
              }}
            >
              <span className="absolute -top-3.5 right-0 font-mono text-[9px] text-rose-400">
                -88 dBm
              </span>
            </div>

            {viewData.channels.map((ch) => {
              const isCurrent = viewData.currentCh === ch.ch;
              const tier = rssiTierColor(ch.avgRssi);
              const avgPct =
                ch.avgRssi !== null ? rssiToPercent(ch.avgRssi) : 0;
              const lastPct =
                ch.lastRssi !== null ? rssiToPercent(ch.lastRssi) : null;
              const txNoise = txAfh?.noise_dbm[ch.ch] ?? null;
              const noisePct =
                txNoise !== null ? rssiToPercent(txNoise) : null;

              return (
                <div
                  key={ch.ch}
                  title={`CH ${ch.ch} (${ch.freqMhz.toFixed(1)} MHz) — ${ch.active ? "Active" : "Blacklisted"} | Hits: ${ch.hits} | Avg: ${ch.avgRssi !== null ? `${ch.avgRssi.toFixed(1)} dBm` : "--"}${txNoise !== null ? ` | TX Noise: ${txNoise.toFixed(1)} dBm` : ""}`}
                  className={`flex flex-col items-center rounded-md px-1 py-1 transition ${
                    isCurrent
                      ? "bg-cyan-500/15 ring-1 ring-cyan-400/80"
                      : !ch.active
                        ? "bg-rose-950/30 opacity-75"
                        : ""
                  }`}
                >
                  {/* Vertical bar well */}
                  <div className="relative flex h-44 w-full items-end justify-center overflow-hidden rounded bg-slate-900/60">
                    {/* TX ambient noise floor overlay */}
                    {noisePct !== null && (
                      <div
                        className="absolute bottom-0 left-0 right-0 bg-purple-500/30 border-t border-purple-400"
                        style={{ height: `${noisePct}%` }}
                      />
                    )}

                    {/* Average RX RSSI bar */}
                    {ch.avgRssi !== null && (
                      <div
                        className={`relative z-10 w-3/5 rounded-t-sm transition-all duration-150 ${tier.bar} ${
                          !ch.active ? "opacity-45" : ""
                        }`}
                        style={{ height: `${Math.max(4, avgPct)}%` }}
                      />
                    )}

                    {/* Latest RX RSSI tick */}
                    {lastPct !== null && (
                      <div
                        className="absolute left-0.5 right-0.5 z-20 h-0.5 bg-white/90"
                        style={{ bottom: `${lastPct}%` }}
                      />
                    )}

                    {!ch.active && (
                      <span className="absolute top-1 z-20 rounded bg-rose-600/80 px-1 font-mono text-[8px] font-bold text-white">
                        BLK
                      </span>
                    )}
                  </div>

                  {/* Labels */}
                  <div className="mt-1.5 text-center font-mono leading-tight tabular-nums">
                    <div
                      className={`text-[10px] font-bold ${
                        isCurrent ? "text-cyan-300" : "text-slate-200"
                      }`}
                    >
                      C{ch.ch}
                    </div>
                    <div className="text-[9px] text-slate-400">
                      {ch.freqMhz.toFixed(1)}
                    </div>
                    <div className={`text-[9px] font-semibold ${tier.text}`}>
                      {ch.avgRssi !== null ? ch.avgRssi.toFixed(0) : "--"}
                    </div>
                    <div className="text-[8px] text-slate-500">
                      {ch.hits}p
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Multi Ground Station Antenna A/B Benchmark */}
      <AntennaCompare
        status={status}
        data={antennaData}
        compareSlotA={compareSlotA}
        compareSlotB={compareSlotB}
        onSelectCompareA={onSelectCompareA}
        onSelectCompareB={onSelectCompareB}
        onSelectRx1={onSelectRx1}
        onSelectRx2={onSelectRx2}
        onReset={onResetAntenna}
      />
    </div>
  );
};
