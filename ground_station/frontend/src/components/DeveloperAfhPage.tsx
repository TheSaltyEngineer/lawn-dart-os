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
  rxAfhStatus: RxAfhStatus | null;
  latestRecCh: number | null;
  latestArmed: boolean;
  lastLoraAck: LoraAckEvent | null;
  loraDumpState: LoraDumpState;
  antennaData: AntennaCompareData;
  onSelectRx1: (device: string | null) => void;
  onSelectRx2: (device: string | null) => void;
  onResetAntenna: () => void;
  onReset: () => void;
}

const RSSI_MIN_DBM = -130;
const RSSI_MAX_DBM = -20;
const BLACKLIST_THRESHOLD_DBM = -88;
const WATERFALL_LIMIT = 60;

function rssiToPercent(rssi: number): number {
  const clamped = Math.max(RSSI_MIN_DBM, Math.min(RSSI_MAX_DBM, rssi));
  return ((clamped - RSSI_MIN_DBM) / (RSSI_MAX_DBM - RSSI_MIN_DBM)) * 100;
}

function rssiTierColor(rssi: number | null): {
  bar: string;
  text: string;
  hex: string;
} {
  if (rssi === null) {
    return {
      bar: "bg-slate-700/50",
      text: "text-slate-400",
      hex: "#64748b",
    };
  }
  if (rssi >= -65) {
    return {
      bar: "bg-emerald-500",
      text: "text-emerald-400",
      hex: "#10b981",
    };
  }
  if (rssi >= -85) {
    return {
      bar: "bg-cyan-500",
      text: "text-cyan-400",
      hex: "#06b6d4",
    };
  }
  if (rssi >= -100) {
    return {
      bar: "bg-amber-500",
      text: "text-amber-400",
      hex: "#f59e0b",
    };
  }
  return {
    bar: "bg-rose-500",
    text: "text-rose-400",
    hex: "#f43f5e",
  };
}

function formatHexMask(mask: number): string {
  return `0x${(mask & 0xffff).toString(16).toUpperCase().padStart(4, "0")}`;
}

export const DeveloperAfhPage: React.FC<DeveloperAfhPageProps> = ({
  status,
  afhData,
  rxAfhStatus,
  latestRecCh,
  latestArmed,
  lastLoraAck,
  loraDumpState,
  antennaData,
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

  const rxUsbConnected =
    status.rx_connected &&
    Boolean(status.rx_port) &&
    !status.rx_port?.startsWith("BLE:");

  // Snapshot frozen view when paused so user can inspect waterfall & table rows
  const [frozenData, setFrozenData] = useState<AfhLiveData | null>(null);
  const viewData = paused && frozenData ? frozenData : afhData;

  const togglePause = () => {
    if (!paused) {
      setFrozenData(afhData);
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

  const handleRxCommand = async (command: "AFH" | "RECOVERY" | "NORMAL") => {
    setBusyAction(`rx_${command}`);
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/dev/rx-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.detail || `RX command ${command} failed`);
      }
      setDevMessage(
        body.reply ? `RX reply: ${body.reply}` : `Sent ${command} to Ground RX.`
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

  const handleSetRecoveryCh = async (ch: number) => {
    setBusyAction("lora_rec_ch");
    setDevError(null);
    setDevMessage(null);
    try {
      const res = await fetch("/api/lora/set-recovery-channel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ch }),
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
      const res = await fetch("/api/lora/flash/info", { method: "POST" });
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
      const res = await fetch("/api/lora/flash/erase", { method: "POST" });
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
        body: JSON.stringify({ start_chunk: 0 }),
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
      await fetch("/api/lora/flash/dump/abort", { method: "POST" });
      setDevMessage("Requested LoRa flash dump abort.");
    } finally {
      setBusyAction(null);
    }
  };

  // Waterfall SVG calculations (last 60 hops, oldest left -> newest right)
  const waterfallHops = useMemo(
    () => viewData.recentHops.slice(-WATERFALL_LIMIT),
    [viewData.recentHops]
  );
  const svgW = 920;
  const svgH = 260;
  const padL = 56;
  const padR = 20;
  const padT = 18;
  const padB = 28;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const freqMin = 903.0;
  const freqMax = 925.5;

  const mapX = (idx: number, total: number) =>
    total <= 1 ? padL + plotW / 2 : padL + (idx / (total - 1)) * plotW;
  const mapY = (freq: number) =>
    padT + ((freqMax - freq) / (freqMax - freqMin)) * plotH;

  const blacklistLineBottomPct = rssiToPercent(BLACKLIST_THRESHOLD_DBM);
  const newestHopsTable = useMemo(
    () => [...viewData.recentHops].reverse().slice(0, 40),
    [viewData.recentHops]
  );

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
                (stride-7 sequence, -88 dBm blacklist / -95 dBm recovery)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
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
                : "SF7 / 250 kHz"}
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
            RX USB Controls:
          </span>
          <button
            type="button"
            disabled={!rxUsbConnected || busyAction !== null}
            onClick={() => handleRxCommand("AFH")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition hover:border-cyan-500/40 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw
              className={`h-3 w-3 ${busyAction === "rx_AFH" ? "animate-spin" : ""}`}
            />
            POLL RX AFH
          </button>
          <button
            type="button"
            disabled={!rxUsbConnected || busyAction !== null}
            onClick={() => handleRxCommand("RECOVERY")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-mono text-[11px] text-amber-300 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ShieldAlert className="h-3 w-3" />
            RX RECOVERY HUNT
          </button>
          <button
            type="button"
            disabled={!rxUsbConnected || busyAction !== null}
            onClick={() => handleRxCommand("NORMAL")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1 font-mono text-[11px] text-slate-200 transition hover:border-cyan-500/40 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Radio className="h-3 w-3" />
            RX NORMAL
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
            {rxAfhStatus && (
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

      {/* Live Hop Trajectory Waterfall (SVG) */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Waves className="h-4 w-4 text-emerald-400" />
            <h3 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-200">
              Frequency Hop Trajectory (Last {WATERFALL_LIMIT} Hops)
            </h3>
          </div>
          <span className="font-mono text-[10px] text-slate-400">
            Hover dots for packet details · Dashed line shows stride-7 jumps
          </span>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#070B14] p-2">
          {waterfallHops.length === 0 ? (
            <div className="flex h-52 items-center justify-center font-mono text-xs text-slate-500">
              Waiting for AFH telemetry packets containing channel data…
            </div>
          ) : (
            <svg
              viewBox={`0 0 ${svgW} ${svgH}`}
              role="img"
              aria-label="Frequency hop trajectory across 903.0 to 925.5 MHz for the most recent hops"
              className="h-auto w-full"
            >
              {/* Horizontal grid lines */}
              {[903.0, 909.0, 915.0, 921.0, 925.5].map((f) => {
                const y = mapY(f);
                return (
                  <g key={f}>
                    <line
                      x1={padL}
                      x2={svgW - padR}
                      y1={y}
                      y2={y}
                      stroke={f === 915.0 ? "rgba(56,189,248,0.35)" : "rgba(148,163,184,0.16)"}
                      strokeDasharray={f === 915.0 ? "4 4" : undefined}
                      strokeWidth={1}
                    />
                    <text
                      x={padL - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      fill="#94a3b8"
                      fontSize={10}
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    >
                      {f.toFixed(1)}
                    </text>
                  </g>
                );
              })}

              {/* Hop transition polyline */}
              {waterfallHops.length > 1 && (
                <polyline
                  fill="none"
                  stroke="rgba(56,189,248,0.45)"
                  strokeWidth={1.3}
                  strokeDasharray="3 3"
                  points={waterfallHops
                    .map(
                      (h, i) =>
                        `${mapX(i, waterfallHops.length).toFixed(1)},${mapY(h.freqMhz).toFixed(1)}`
                    )
                    .join(" ")}
                />
              )}

              {/* Hop dots */}
              {waterfallHops.map((h, i) => {
                const cx = mapX(i, waterfallHops.length);
                const cy = mapY(h.freqMhz);
                const isLatest = i === waterfallHops.length - 1;
                const dotColor = rssiTierColor(h.rssi).hex;
                return (
                  <g key={h.id}>
                    {isLatest && (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={9}
                        fill="none"
                        stroke="#38bdf8"
                        strokeWidth={1.5}
                        opacity={0.85}
                      />
                    )}
                    <circle
                      cx={cx}
                      cy={cy}
                      r={isLatest ? 5 : 3.6}
                      fill={dotColor}
                      stroke="#070B14"
                      strokeWidth={1}
                    >
                      <title>
                        {`Pkt #${h.pkt} | CH ${h.ch} (${h.freqMhz.toFixed(1)} MHz) | RSSI ${h.rssi.toFixed(1)} dBm | SNR ${h.snr.toFixed(1)} dB${h.jumpMhz !== null ? ` | Jump ${h.jumpMhz > 0 ? "+" : ""}${h.jumpMhz.toFixed(1)} MHz` : ""}`}
                      </title>
                    </circle>
                  </g>
                );
              })}

              {/* Axis captions */}
              <text
                x={padL}
                y={svgH - 8}
                fill="#64748b"
                fontSize={10}
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                Older ({waterfallHops.length} hops)
              </text>
              <text
                x={svgW - padR}
                y={svgH - 8}
                textAnchor="end"
                fill="#64748b"
                fontSize={10}
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                Latest (Pkt #{waterfallHops[waterfallHops.length - 1].pkt})
              </text>
            </svg>
          )}
        </div>
      </section>

      {/* Per-Channel Metrics Table & Recent Hop Feed */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <h3
            id="afh-channels-table-title"
            className="mb-3 font-mono text-xs font-semibold uppercase tracking-wider text-slate-200"
          >
            Per-Channel Metrics (CH 0 – CH 15)
          </h3>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="afh-channels-table-title"
            className="afh-table-wrapper rounded-lg border border-slate-800 bg-[#0B0F19]"
          >
            <table className="afh-table afh-channels-table w-full text-left font-mono text-xs tabular-nums">
              <caption className="sr-only">
                AFH channel metrics including frequency, hop order, status,
                packet hits, RSSI statistics, SNR, and TX noise floor
              </caption>
              <thead>
                <tr className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                  <th scope="col" className="px-2.5 py-2">CH</th>
                  <th scope="col" className="px-2.5 py-2">Freq</th>
                  <th scope="col" className="px-2.5 py-2">Slot</th>
                  <th scope="col" className="px-2.5 py-2">Status</th>
                  <th scope="col" className="px-2.5 py-2">Hits</th>
                  <th scope="col" className="px-2.5 py-2">Last</th>
                  <th scope="col" className="px-2.5 py-2">Avg</th>
                  <th scope="col" className="px-2.5 py-2">Min / Max</th>
                  <th scope="col" className="px-2.5 py-2">SNR</th>
                  <th scope="col" className="px-2.5 py-2">TX Noise</th>
                </tr>
              </thead>
              <tbody>
                {viewData.channels.map((ch) => {
                  const isCurrent = viewData.currentCh === ch.ch;
                  const txNoise = txAfh?.noise_dbm[ch.ch] ?? null;
                  const tier = rssiTierColor(ch.avgRssi);
                  return (
                    <tr
                      key={ch.ch}
                      className={`border-b border-slate-800/60 last:border-b-0 ${
                        isCurrent ? "bg-cyan-500/10" : ""
                      }`}
                    >
                      <th
                        scope="row"
                        className="px-2.5 py-1.5 font-semibold text-slate-100"
                      >
                        CH {ch.ch}
                      </th>
                      <td className="px-2.5 py-1.5 text-slate-300">
                        {ch.freqMhz.toFixed(1)}
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-400">
                        #{ch.hopOrder}
                      </td>
                      <td className="px-2.5 py-1.5">
                        {ch.active ? (
                          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400">
                            ACTIVE
                          </span>
                        ) : (
                          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-400">
                            BLK
                          </span>
                        )}
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-300">{ch.hits}</td>
                      <td className="px-2.5 py-1.5 text-slate-300">
                        {ch.lastRssi !== null ? ch.lastRssi.toFixed(1) : "--"}
                      </td>
                      <td className={`px-2.5 py-1.5 font-semibold ${tier.text}`}>
                        {ch.avgRssi !== null ? ch.avgRssi.toFixed(1) : "--"}
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-400">
                        {ch.minRssi !== null && ch.maxRssi !== null
                          ? `${ch.minRssi.toFixed(0)} / ${ch.maxRssi.toFixed(0)}`
                          : "--"}
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-300">
                        {ch.avgSnr !== null ? ch.avgSnr.toFixed(1) : "--"}
                      </td>
                      <td className="px-2.5 py-1.5 text-purple-300">
                        {txNoise !== null ? `${txNoise.toFixed(1)}` : "--"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <h3
            id="afh-hops-table-title"
            className="mb-3 font-mono text-xs font-semibold uppercase tracking-wider text-slate-200"
          >
            Recent Hop Log (Newest 40)
          </h3>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="afh-hops-table-title"
            className="afh-table-wrapper rounded-lg border border-slate-800 bg-[#0B0F19]"
          >
            <table className="afh-table afh-hops-table w-full text-left font-mono text-xs tabular-nums">
              <caption className="sr-only">
                Recent frequency hops with packet ID, channel, frequency, jump
                delta, RSSI, SNR, channel mask, and mode
              </caption>
              <thead>
                <tr className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                  <th scope="col" className="px-2.5 py-2">Pkt</th>
                  <th scope="col" className="px-2.5 py-2">CH</th>
                  <th scope="col" className="px-2.5 py-2">Freq</th>
                  <th scope="col" className="px-2.5 py-2">Jump</th>
                  <th scope="col" className="px-2.5 py-2">RSSI</th>
                  <th scope="col" className="px-2.5 py-2">SNR</th>
                  <th scope="col" className="px-2.5 py-2">Mask</th>
                  <th scope="col" className="px-2.5 py-2">Mode</th>
                </tr>
              </thead>
              <tbody>
                {newestHopsTable.length === 0 ? (
                  <tr>
                    <td
                      colSpan={8}
                      className="px-3 py-6 text-center text-slate-500"
                    >
                      No hops recorded yet.
                    </td>
                  </tr>
                ) : (
                  newestHopsTable.map((h) => {
                    const tier = rssiTierColor(h.rssi);
                    return (
                      <tr
                        key={h.id}
                        className="border-b border-slate-800/60 last:border-b-0"
                      >
                        <th
                          scope="row"
                          className="px-2.5 py-1.5 font-semibold text-slate-200"
                        >
                          #{h.pkt}
                        </th>
                        <td className="px-2.5 py-1.5 text-cyan-300">
                          C{h.ch}
                        </td>
                        <td className="px-2.5 py-1.5 text-slate-300">
                          {h.freqMhz.toFixed(1)}
                        </td>
                        <td className="px-2.5 py-1.5 text-slate-400">
                          {h.jumpMhz !== null
                            ? `${h.jumpMhz > 0 ? "+" : ""}${h.jumpMhz.toFixed(1)}`
                            : "--"}
                        </td>
                        <td className={`px-2.5 py-1.5 font-semibold ${tier.text}`}>
                          {h.rssi.toFixed(1)}
                        </td>
                        <td className="px-2.5 py-1.5 text-slate-300">
                          {h.snr.toFixed(1)}
                        </td>
                        <td className="px-2.5 py-1.5 text-slate-400">
                          {h.mask !== null ? formatHexMask(h.mask) : "--"}
                        </td>
                        <td className="px-2.5 py-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              h.mode === "RECOVERY"
                                ? "bg-amber-500/15 text-amber-400"
                                : "bg-cyan-500/15 text-cyan-300"
                            }`}
                          >
                            {h.mode === "RECOVERY" ? "REC" : "AFH"}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Dual Ground Station Antenna A/B Benchmark */}
      <AntennaCompare
        status={status}
        data={antennaData}
        onSelectRx1={onSelectRx1}
        onSelectRx2={onSelectRx2}
        onReset={onResetAntenna}
      />
    </div>
  );
};
