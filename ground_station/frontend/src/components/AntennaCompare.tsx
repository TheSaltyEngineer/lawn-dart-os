import React, { useMemo, useState } from "react";
import { Radio, RotateCcw, Signal, Trophy } from "lucide-react";
import type uPlot from "uplot";
import type { AntennaCompareData, SystemStatus } from "../types";
import { UPlotChart, type SeriesConfig } from "./UPlotChart";

interface AntennaCompareProps {
  status: SystemStatus;
  data: AntennaCompareData;
  compareSlotA: string | null;
  compareSlotB: string | null;
  onSelectCompareA: (stationId: string | null) => void;
  onSelectCompareB: (stationId: string | null) => void;
  onSelectRx1: (device: string | null) => void;
  onSelectRx2: (device: string | null) => void;
  onReset: () => void;
}

export const AntennaCompare: React.FC<AntennaCompareProps> = ({
  status,
  data,
  compareSlotA,
  compareSlotB,
  onSelectCompareA,
  onSelectCompareB,
  onReset,
}) => {
  const defaultNameA =
    status.ground_stations.find((g) => g.station_id === compareSlotA)?.name ??
    status.ground_stations[0]?.name ??
    "GS-1";
  const defaultNameB =
    status.ground_stations.find((g) => g.station_id === compareSlotB)?.name ??
    status.ground_stations[1]?.name ??
    "GS-2";
  const [labelA, setLabelA] = useState(defaultNameA);
  const [labelB, setLabelB] = useState(defaultNameB);

  const rssiSeries: SeriesConfig[] = useMemo(
    () => [
      { label: `${labelA} RSSI`, stroke: "#38bdf8", width: 2 },
      { label: `${labelB} RSSI`, stroke: "#fb923c", width: 2 },
    ],
    [labelA, labelB]
  );

  const snrSeries: SeriesConfig[] = useMemo(
    () => [
      { label: `${labelA} SNR`, stroke: "#34d399", width: 2 },
      { label: `${labelB} SNR`, stroke: "#f472b6", width: 2 },
    ],
    [labelA, labelB]
  );

  const rssiPlotData = useMemo<uPlot.AlignedData>(
    () => [data.timesSec, data.rssiA, data.rssiB],
    [data]
  );

  const snrPlotData = useMemo<uPlot.AlignedData>(
    () => [data.timesSec, data.snrA, data.snrB],
    [data]
  );

  const rateA =
    data.statsA.count + data.statsA.loss > 0
      ? (data.statsA.count / (data.statsA.count + data.statsA.loss)) * 100
      : null;
  const rateB =
    data.statsB.count + data.statsB.loss > 0
      ? (data.statsB.count / (data.statsB.count + data.statsB.loss)) * 100
      : null;

  const winnerText =
    data.avgDeltaRssi === null
      ? "Connect both Ground RX boards (with different antennas) to compare live paired packets."
      : Math.abs(data.avgDeltaRssi) < 0.5
        ? `Tie (within 0.5 dB across ${data.matchedCount.toLocaleString()} matched packets)`
        : data.avgDeltaRssi > 0
          ? `${labelB} leads by +${data.avgDeltaRssi.toFixed(1)} dB RSSI (${data.matchedCount.toLocaleString()} matched packets)`
          : `${labelA} leads by +${Math.abs(data.avgDeltaRssi).toFixed(1)} dB RSSI (${data.matchedCount.toLocaleString()} matched packets)`;

  return (
    <div className="space-y-4">
      {/* Header + Winner Banner */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Signal className="h-5 w-5 text-cyan-400" />
            <div>
              <h2 className="font-mono text-sm font-semibold uppercase tracking-wider text-slate-100">
                Dual Ground Station — Antenna A/B Benchmark
              </h2>
              <p className="font-mono text-xs text-slate-400">
                Plug in two Ground RX XIAOs simultaneously; matched packet IDs
                are compared in real time.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onReset}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40 hover:text-cyan-300"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            RESET BENCHMARK
          </button>
        </div>

        {/* Matched Delta Banner */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-4 py-3">
          <div className="flex items-center gap-2 font-mono text-xs text-cyan-200">
            <Trophy className="h-4 w-4 text-amber-400" />
            <span>{winnerText}</span>
          </div>
          <div className="flex items-center gap-4 font-mono text-xs tabular-nums">
            <span className="text-slate-300">
              Δ RSSI (B−A):{" "}
              <strong
                className={
                  data.avgDeltaRssi === null
                    ? "text-slate-400"
                    : data.avgDeltaRssi >= 0
                      ? "text-orange-300"
                      : "text-sky-300"
                }
              >
                {data.avgDeltaRssi !== null
                  ? `${data.avgDeltaRssi >= 0 ? "+" : ""}${data.avgDeltaRssi.toFixed(2)} dB`
                  : "--"}
              </strong>
            </span>
            <span className="text-slate-300">
              Δ SNR (B−A):{" "}
              <strong
                className={
                  data.avgDeltaSnr === null
                    ? "text-slate-400"
                    : data.avgDeltaSnr >= 0
                      ? "text-pink-300"
                      : "text-emerald-300"
                }
              >
                {data.avgDeltaSnr !== null
                  ? `${data.avgDeltaSnr >= 0 ? "+" : ""}${data.avgDeltaSnr.toFixed(2)} dB`
                  : "--"}
              </strong>
            </span>
          </div>
        </div>
      </section>

      {/* Side-by-side Receiver Cards */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* Antenna A Card */}
        <section className="rounded-xl border border-sky-500/30 bg-[#111827] p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Radio
                className={`h-4 w-4 ${
                  status.rx_connected ? "text-sky-400" : "text-slate-500"
                }`}
              />
              <input
                type="text"
                aria-label="Antenna A Label"
                value={labelA}
                onChange={(e) => setLabelA(e.target.value)}
                className="rounded border border-slate-800 bg-[#0B0F19] px-2 py-0.5 font-mono text-xs font-semibold text-sky-300 focus:border-sky-500/50 focus:outline-none"
              />
            </div>

            <select
              aria-label="Antenna A Ground Station"
              value={compareSlotA ?? ""}
              onChange={(e) =>
                onSelectCompareA(e.target.value === "" ? null : e.target.value)
              }
              className="rounded border border-slate-800 bg-[#0B0F19] px-2 py-1 font-mono text-xs text-slate-200 focus:outline-none"
            >
              <option value="">Auto (1st GS)</option>
              {status.ground_stations.map((gs) => (
                <option key={gs.station_id} value={gs.station_id}>
                  {gs.name} ({gs.device.replace("/dev/", "")})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                LIVE RSSI
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-sky-400">
                {data.statsA.latestRssi !== null
                  ? `${data.statsA.latestRssi.toFixed(1)}`
                  : "--.-"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">
                  dBm
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                AVG RSSI
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-slate-100">
                {data.statsA.avgRssi !== null
                  ? `${data.statsA.avgRssi.toFixed(1)}`
                  : "--.-"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">
                  dBm
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                AVG SNR
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-emerald-400">
                {data.statsA.avgSnr !== null
                  ? `${data.statsA.avgSnr.toFixed(1)}`
                  : "--.-"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">
                  dB
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                RX / LOSS
              </div>
              <div className="font-mono text-sm font-bold tabular-nums text-slate-200">
                {data.statsA.count} / {data.statsA.loss}
                <div className="text-[10px] font-normal text-slate-400">
                  {rateA !== null ? `${rateA.toFixed(1)}% ok` : "--"}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Antenna B Card */}
        <section className="rounded-xl border border-orange-500/30 bg-[#111827] p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Radio
                className={`h-4 w-4 ${
                  status.rx2_connected ? "text-orange-400" : "text-slate-500"
                }`}
              />
              <input
                type="text"
                aria-label="Antenna B Label"
                value={labelB}
                onChange={(e) => setLabelB(e.target.value)}
                className="rounded border border-slate-800 bg-[#0B0F19] px-2 py-0.5 font-mono text-xs font-semibold text-orange-300 focus:border-orange-500/50 focus:outline-none"
              />
            </div>

            <select
              aria-label="Antenna B Ground Station"
              value={compareSlotB ?? ""}
              onChange={(e) =>
                onSelectCompareB(e.target.value === "" ? null : e.target.value)
              }
              className="rounded border border-slate-800 bg-[#0B0F19] px-2 py-1 font-mono text-xs text-slate-200 focus:outline-none"
            >
              <option value="">Auto (2nd GS)</option>
              {status.ground_stations.map((gs) => (
                <option key={gs.station_id} value={gs.station_id}>
                  {gs.name} ({gs.device.replace("/dev/", "")})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                LIVE RSSI
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-orange-400">
                {data.statsB.latestRssi !== null
                  ? `${data.statsB.latestRssi.toFixed(1)}`
                  : "--.-"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">
                  dBm
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                AVG RSSI
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-slate-100">
                {data.statsB.avgRssi !== null
                  ? `${data.statsB.avgRssi.toFixed(1)}`
                  : "--.-"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">
                  dBm
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                AVG SNR
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-pink-400">
                {data.statsB.avgSnr !== null
                  ? `${data.statsB.avgSnr.toFixed(1)}`
                  : "--.-"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">
                  dB
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
              <div className="font-mono text-[10px] text-slate-500">
                RX / LOSS
              </div>
              <div className="font-mono text-sm font-bold tabular-nums text-slate-200">
                {data.statsB.count} / {data.statsB.loss}
                <div className="text-[10px] font-normal text-slate-400">
                  {rateB !== null ? `${rateB.toFixed(1)}% ok` : "--"}
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Overlay Comparison Charts */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <h3 className="mb-2 font-mono text-xs font-semibold uppercase tracking-wider text-slate-300">
            RSSI Comparison (dBm — 60s Window)
          </h3>
          <UPlotChart data={rssiPlotData} series={rssiSeries} height={240} />
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <h3 className="mb-2 font-mono text-xs font-semibold uppercase tracking-wider text-slate-300">
            SNR Comparison (dB — 60s Window)
          </h3>
          <UPlotChart data={snrPlotData} series={snrSeries} height={240} />
        </section>
      </div>
    </div>
  );
};
