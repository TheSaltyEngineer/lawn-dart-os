import React, { useState } from "react";
import { Box, Compass, RotateCcw } from "lucide-react";
import type { Quaternion } from "../utils/imuAhrs";
import { Rocket3DViewer } from "./Rocket3DViewer";

interface AttitudeVisualizerProps {
  pitchDeg: number;
  rollDeg: number;
  quat: Quaternion;
  gTotal: number;
  onZero: () => void;
}

export const AttitudeVisualizer: React.FC<AttitudeVisualizerProps> = ({
  pitchDeg,
  rollDeg,
  quat,
  gTotal,
  onZero,
}) => {
  const [viewMode, setViewMode] = useState<"3d" | "2d">("3d");
  const clampedPitchPx = Math.max(-55, Math.min(55, pitchDeg * 1.1));

  return (
    <section className="flex flex-col rounded-xl border border-slate-800 bg-[#111827] p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Compass className="h-4 w-4 text-cyan-400" />
          <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-300">
            Attitude Indicator
          </h2>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="flex rounded border border-slate-700 bg-[#0B0F19] p-0.5 font-mono text-[10px]">
            <button
              type="button"
              onClick={() => setViewMode("3d")}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition ${
                viewMode === "3d"
                  ? "bg-cyan-500/20 text-cyan-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Box className="h-2.5 w-2.5" />
              3D
            </button>
            <button
              type="button"
              onClick={() => setViewMode("2d")}
              className={`rounded px-1.5 py-0.5 transition ${
                viewMode === "2d"
                  ? "bg-cyan-500/20 text-cyan-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              2D
            </button>
          </div>

          <button
            type="button"
            onClick={onZero}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/60 px-2 py-0.5 font-mono text-[10px] text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-300"
          >
            <RotateCcw className="h-3 w-3" />
            ZERO
          </button>
        </div>
      </div>

      {viewMode === "3d" ? (
        <Rocket3DViewer quat={quat} />
      ) : (
        /* Artificial Horizon + Rocket Silhouette */
        <div className="relative mx-auto flex h-48 w-48 items-center justify-center overflow-hidden rounded-full border-2 border-slate-700 bg-[#070B14] shadow-inner">
        {/* Moving Sky/Ground Horizon */}
        <div
          className="absolute inset-[-60px] transition-transform duration-75 ease-linear"
          style={{
            transform: `rotate(${-rollDeg}deg) translateY(${clampedPitchPx}px)`,
          }}
        >
          <div className="h-1/2 w-full bg-gradient-to-b from-sky-950/60 to-cyan-900/30" />
          <div className="h-[2px] w-full bg-cyan-400/80 shadow-[0_0_8px_rgba(34,211,238,0.7)]" />
          <div className="h-1/2 w-full bg-gradient-to-b from-amber-950/35 to-stone-950/70" />
        </div>

        {/* Fixed Pitch Ladder & Rocket Reticle */}
        <svg
          viewBox="0 0 120 120"
          className="relative z-10 h-36 w-36"
          aria-label="Rocket attitude reticle"
        >
          {/* Outer degree ticks */}
          <circle
            cx="60"
            cy="60"
            r="54"
            fill="none"
            stroke="rgba(148,163,184,0.2)"
            strokeWidth="1"
            strokeDasharray="3 5"
          />
          {/* Pitch reference bars */}
          <line x1="42" y1="40" x2="78" y2="40" stroke="#475569" strokeWidth="1" />
          <line x1="48" y1="50" x2="72" y2="50" stroke="#475569" strokeWidth="1" />
          <line x1="48" y1="70" x2="72" y2="70" stroke="#475569" strokeWidth="1" />
          <line x1="42" y1="80" x2="78" y2="80" stroke="#475569" strokeWidth="1" />

          {/* Center Rocket Nosecone & Fin Reticle */}
          <path
            d="M60 32 L67 52 L67 74 L75 84 L67 84 L67 88 L53 88 L53 84 L45 84 L53 74 L53 52 Z"
            fill="rgba(34, 211, 238, 0.16)"
            stroke="#22d3ee"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="60" cy="60" r="2.2" fill="#f8fafc" />
        </svg>
      </div>
      )}

      {/* Numeric Readouts */}
      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-lg border border-slate-800/80 bg-[#0B0F19] p-2">
          <div className="font-mono text-[10px] text-slate-500">PITCH</div>
          <div className="font-mono text-sm font-bold tabular-nums text-slate-100">
            {pitchDeg >= 0 ? "+" : ""}
            {pitchDeg.toFixed(1)}°
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0B0F19] p-2">
          <div className="font-mono text-[10px] text-slate-500">ROLL</div>
          <div className="font-mono text-sm font-bold tabular-nums text-slate-100">
            {rollDeg >= 0 ? "+" : ""}
            {rollDeg.toFixed(1)}°
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0B0F19] p-2">
          <div className="font-mono text-[10px] text-slate-500">|G| TOTAL</div>
          <div className="font-mono text-sm font-bold tabular-nums text-cyan-300">
            {gTotal.toFixed(2)}g
          </div>
        </div>
      </div>
    </section>
  );
};
