import React, { useRef, useState } from "react";
import { GripHorizontal } from "lucide-react";

export interface GridSpan {
  cols: 1 | 2 | 3 | 4;
  rows: 1 | 2 | 3;
}

interface GridWindowProps {
  id: string;
  span: GridSpan;
  onSpanChange: (id: string, next: GridSpan) => void;
  onReorder: (sourceId: string, targetId: string) => void;
  children: React.ReactNode;
}

const COL_CLASSES: Record<1 | 2 | 3 | 4, string> = {
  1: "md:col-span-1",
  2: "md:col-span-2",
  3: "md:col-span-3",
  4: "md:col-span-4",
};

const ROW_CLASSES: Record<1 | 2 | 3, string> = {
  1: "md:row-span-1 h-[340px]",
  2: "md:row-span-2 h-[480px]",
  3: "md:row-span-3 h-[660px]",
};

export const GridWindow: React.FC<GridWindowProps> = ({
  id,
  span,
  onSpanChange,
  onReorder,
  children,
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [resizing, setResizing] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();

    const el = wrapperRef.current;
    const gridEl = el?.parentElement;
    if (!el || !gridEl) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const startCols = span.cols;
    const startRows = span.rows;
    const colWidth = Math.max(160, gridEl.clientWidth / 4);
    const rowStepPx = 120;

    setResizing(true);

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;

      const deltaCols = Math.round(dx / (colWidth * 0.65));
      const deltaRows = Math.round(dy / rowStepPx);

      const nextCols = Math.max(1, Math.min(4, startCols + deltaCols)) as
        | 1
        | 2
        | 3
        | 4;
      const nextRows = Math.max(1, Math.min(3, startRows + deltaRows)) as
        | 1
        | 2
        | 3;

      onSpanChange(id, { cols: nextCols, rows: nextRows });
    };

    const onUp = () => {
      setResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <div
      ref={wrapperRef}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const sourceId = e.dataTransfer.getData("text/plain");
        if (sourceId && sourceId !== id) {
          onReorder(sourceId, id);
        }
      }}
      className={`group relative flex flex-col ${COL_CLASSES[span.cols]} ${ROW_CLASSES[span.rows]} transition-all duration-150 ${
        resizing || dragOver ? "ring-2 ring-cyan-400/80 rounded-2xl" : ""
      }`}
    >
      {/* Top-center drag-to-reorder handle */}
      <div
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData("text/plain", id);
          e.dataTransfer.effectAllowed = "move";
        }}
        title="Drag to reorder window"
        className="absolute left-1/2 top-0.5 z-20 -translate-x-1/2 cursor-grab rounded-full px-2.5 py-0.5 text-slate-400 opacity-35 transition hover:bg-slate-900/15 hover:opacity-100 active:cursor-grabbing group-hover:opacity-80"
      >
        <GripHorizontal className="h-3.5 w-3.5" />
      </div>

      <div className="flex h-full w-full flex-col [&>section]:flex [&>section]:h-full [&>section]:flex-col [&>section]:pt-5">
        {children}
      </div>

      {/* Bottom-right snap-resize handle + live grid badge */}
      <div
        onPointerDown={handleResizePointerDown}
        title="Drag to snap width (1–4 cols) & height (1–3 rows)"
        className="absolute bottom-1.5 right-1.5 z-20 flex cursor-nwse-resize items-center gap-1 rounded-md px-1.5 py-0.5 opacity-40 transition hover:bg-slate-900/20 hover:opacity-100 group-hover:opacity-80"
      >
        {resizing && (
          <span className="rounded bg-cyan-500 px-1.5 py-0.5 font-mono text-[9px] font-bold text-slate-950">
            {span.cols}/4 × {span.rows}H
          </span>
        )}
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          className="text-slate-500"
          aria-hidden="true"
        >
          <path
            d="M11 3L3 11M11 7L7 11M11 10.5L10.5 11"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      </div>
    </div>
  );
};
