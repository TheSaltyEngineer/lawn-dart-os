import React, { useEffect, useRef } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";

export interface SeriesConfig {
  label: string;
  stroke: string;
  width?: number;
  fill?: string;
}

interface UPlotChartProps {
  data: uPlot.AlignedData;
  series: SeriesConfig[];
  height?: number;
  fillHeight?: boolean;
  yLabel?: string;
  xIsSecondsRelative?: boolean;
}

export const UPlotChart: React.FC<UPlotChartProps> = ({
  data,
  series,
  height = 220,
  fillHeight = false,
  yLabel,
  xIsSecondsRelative = true,
}) => {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);

  useEffect(() => {
    const outer = outerRef.current;
    const mount = mountRef.current;
    if (!outer || !mount) return;

    const calcHeight = (availH: number) =>
      fillHeight && availH > 90 ? Math.max(100, Math.floor(availH) - 46) : height;

    const opts: uPlot.Options = {
      width: outer.clientWidth || 500,
      height: calcHeight(outer.clientHeight),
      padding: [10, 12, 0, 0],
      cursor: {
        drag: { x: false, y: false },
      },
      scales: {
        x: { time: false },
      },
      axes: [
        {
          stroke: "#64748b",
          grid: { stroke: "rgba(30, 41, 59, 0.8)", width: 1 },
          ticks: { stroke: "#334155", width: 1 },
          font: "10px JetBrains Mono, monospace",
          values: (_u, vals) =>
            vals.map((v) =>
              xIsSecondsRelative ? `${v.toFixed(0)}s` : `${v.toFixed(1)}s`
            ),
        },
        {
          label: yLabel,
          labelSize: 12,
          labelFont: "10px JetBrains Mono, monospace",
          stroke: "#64748b",
          grid: { stroke: "rgba(30, 41, 59, 0.8)", width: 1 },
          ticks: { stroke: "#334155", width: 1 },
          font: "10px JetBrains Mono, monospace",
          size: 52,
        },
      ],
      series: [
        { label: "Time (s)" },
        ...series.map((s) => ({
          label: s.label,
          stroke: s.stroke,
          width: s.width ?? 1.75,
          fill: s.fill,
          spanGaps: true,
          points: { show: false },
        })),
      ],
    };

    const plot = new uPlot(opts, data, mount);
    plotRef.current = plot;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        const h = calcHeight(entry.contentRect.height);
        if (w > 0 && plotRef.current) {
          plotRef.current.setSize({ width: w, height: h });
        }
      }
    });
    observer.observe(outer);

    return () => {
      observer.disconnect();
      plot.destroy();
      plotRef.current = null;
    };
  }, [height, fillHeight, yLabel, xIsSecondsRelative, series]);

  useEffect(() => {
    if (plotRef.current) {
      plotRef.current.setData(data);
    }
  }, [data]);

  if (fillHeight) {
    return (
      <div
        ref={outerRef}
        className="relative min-h-[140px] w-full flex-1 overflow-hidden"
      >
        <div ref={mountRef} className="absolute inset-0" />
      </div>
    );
  }

  return (
    <div ref={outerRef} className="w-full">
      <div ref={mountRef} className="w-full" />
    </div>
  );
};
