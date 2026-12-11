import React, { useMemo } from "react";
import { Radio, Signal } from "lucide-react";
import type uPlot from "uplot";
import { UPlotChart, type SeriesConfig } from "./UPlotChart";

interface RfLinkHealthCardProps {
  title?: string;
  portLabel?: string | null;
  timesSec: number[];
  rssiHistory: number[];
  snrHistory: number[];
  latestRssi: number | null;
  latestSnr: number | null;
  packetCount: number;
  sessionLogFile: string | null;
}

export const RfLinkHealthCard: React.FC<RfLinkHealthCardProps> = ({
  title = "RF Link Health (915 MHz)",
  portLabel,
  timesSec,
  rssiHistory,
  snrHistory,
  latestRssi,
  latestSnr,
  packetCount,
  sessionLogFile,
}) => {
  const rssiSeries: SeriesConfig[] = useMemo(
    () => [
      { label: "RSSI (dBm)", stroke: "#38bdf8", width: 2 },
      { label: "SNR (dB)", stroke: "#34d399", width: 2 },
    ],
    []
  );

  const chartData = useMemo<uPlot.AlignedData>(
    () => [timesSec, rssiHistory, snrHistory],
    [timesSec, rssiHistory, snrHistory]
  );

  const signalQuality =
    latestRssi === null
      ? { label: "NO SIGNAL", cls: "text-slate-400 bg-slate-800/70" }
      : latestRssi >= -85
        ? { label: "STRONG", cls: "text-emerald-400 bg-emerald-500/15" }
        : latestRssi >= -105
          ? { label: "NOMINAL", cls: "text-amber-400 bg-amber-500/15" }
          : { label: "WEAK", cls: "text-rose-400 bg-rose-500/15" };

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Signal className="h-4 w-4 text-cyan-400" />
          <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-300">
            {title}
          </h2>
          {portLabel && (
            <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
              {portLabel.replace("/dev/", "")}
            </span>
          )}
        </div>
        <span
          className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${signalQuality.cls}`}
        >
          {signalQuality.label}
        </span>
      </div>

      <div className="mb-3 grid grid-cols-3 gap-2">
        <div className="rounded-lg border border-slate-800/80 bg-[#0B0F19] p-2.5">
          <div className="font-mono text-[10px] text-slate-500">RSSI</div>
          <div className="font-mono text-lg font-bold tabular-nums text-sky-400">
            {latestRssi !== null ? `${latestRssi.toFixed(1)}` : "--.-"}
            <span className="ml-1 text-[11px] font-normal text-slate-500">
              dBm
            </span>
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0B0F19] p-2.5">
          <div className="font-mono text-[10px] text-slate-500">SNR</div>
          <div className="font-mono text-lg font-bold tabular-nums text-emerald-400">
            {latestSnr !== null ? `${latestSnr.toFixed(1)}` : "--.-"}
            <span className="ml-1 text-[11px] font-normal text-slate-500">
              dB
            </span>
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0B0F19] p-2.5">
          <div className="font-mono text-[10px] text-slate-500">PACKETS RX</div>
          <div className="font-mono text-lg font-bold tabular-nums text-slate-100">
            {(packetCount ?? 0).toLocaleString()}
          </div>
        </div>
      </div>

      <UPlotChart
        data={chartData}
        series={rssiSeries}
        height={150}
        fillHeight
      />

      <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-slate-500">
        <span className="flex items-center gap-1">
          <Radio className="h-3 w-3" />
          SF7 / BW 250 kHz / CR 4:5
        </span>
        <span className="truncate max-w-[200px]" title={sessionLogFile ?? ""}>
          {sessionLogFile ? `LOG: ${sessionLogFile}` : "LOG: WAITING"}
        </span>
      </div>
    </section>
  );
};
