import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Flame, Gauge, RotateCcw } from "lucide-react";
import type uPlot from "uplot";
import { AttitudeVisualizer } from "./components/AttitudeVisualizer";
import { DeveloperAfhPage } from "./components/DeveloperAfhPage";
import { FlashManager } from "./components/FlashManager";
import { GridWindow, type GridSpan } from "./components/GridWindow";
import { RfLinkHealthCard } from "./components/RfLinkHealthCard";
import {
  TopStatusBar,
  type DashboardTab,
  type StandbyOverrideMode,
} from "./components/TopStatusBar";
import { UPlotChart, type SeriesConfig } from "./components/UPlotChart";
import type {
  AfhChannelStats,
  AfhHopEvent,
  AfhLiveData,
  AntennaCompareData,
  DumpProgress,
  LoraAckEvent,
  LoraDumpState,
  RxAfhStatus,
  RxChannelStats,
  SystemStatus,
  TelemetryFrame,
} from "./types";
import { ImuAhrsFilter } from "./utils/imuAhrs";

const SLIDING_WINDOW_SEC = 30.0;
const AFH_MAX_RECENT_HOPS = 120;
const AFH_CHANNELS_MHZ = [
  903.0, 904.5, 906.0, 907.5,
  909.0, 910.5, 912.0, 913.5,
  915.0, 916.5, 918.0, 919.5,
  921.0, 922.5, 924.0, 925.5,
];
const AFH_HOP_SEQUENCE = [8, 15, 6, 13, 4, 11, 2, 9, 0, 7, 14, 5, 12, 3, 10, 1];

function countMaskBits(mask: number): number {
  let count = 0;
  for (let c = 0; c < 16; c++) {
    if (mask & (1 << c)) count++;
  }
  return count;
}

function createEmptyAfhChannels(mask = 0xffff): AfhChannelStats[] {
  return AFH_CHANNELS_MHZ.map((freqMhz, ch) => ({
    ch,
    freqMhz,
    hopOrder: AFH_HOP_SEQUENCE.indexOf(ch),
    active: (mask & (1 << ch)) !== 0,
    hits: 0,
    lastRssi: null,
    avgRssi: null,
    minRssi: null,
    maxRssi: null,
    lastSnr: null,
    avgSnr: null,
    lastSeenMs: null,
  }));
}

function createEmptyAfhLiveData(): AfhLiveData {
  return {
    channels: createEmptyAfhChannels(0xffff),
    recentHops: [],
    currentCh: null,
    currentFreqMhz: null,
    currentMask: 0xffff,
    activeCount: 16,
    currentMode: "AFH",
    totalHops: 0,
    hopRateHz: 0,
    lastPacketMs: null,
  };
}

type GridLayoutMap = Record<string, GridSpan>;

const DEFAULT_GRID_ORDER = ["rf1", "rf2", "attitude", "accel", "gyro"];

const DEFAULT_GRID_LAYOUT: GridLayoutMap = {
  rf1: { cols: 2, rows: 1 },
  rf2: { cols: 2, rows: 1 },
  attitude: { cols: 2, rows: 2 },
  accel: { cols: 2, rows: 2 },
  gyro: { cols: 4, rows: 1 },
};

interface SlidingBuffers {
  timesSec: number[];
  ax: number[];
  ay: number[];
  az: number[];
  gTotal: number[];
  gx: number[];
  gy: number[];
  gz: number[];
  rssi: number[];
  snr: number[];
}

const EMPTY_BUFFERS: SlidingBuffers = {
  timesSec: [],
  ax: [],
  ay: [],
  az: [],
  gTotal: [],
  gx: [],
  gy: [],
  gz: [],
  rssi: [],
  snr: [],
};

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<DashboardTab>("live");
  const [gridLayout, setGridLayout] = useState<GridLayoutMap>(() => {
    try {
      const saved = window.localStorage.getItem("lawndart-grid-layout");
      if (saved) return { ...DEFAULT_GRID_LAYOUT, ...JSON.parse(saved) };
    } catch {
      // Ignore malformed storage
    }
    return DEFAULT_GRID_LAYOUT;
  });

  const [gridOrder, setGridOrder] = useState<string[]>(() => {
    try {
      const saved = window.localStorage.getItem("lawndart-grid-order");
      if (saved) {
        const parsed = JSON.parse(saved) as string[];
        if (
          Array.isArray(parsed) &&
          DEFAULT_GRID_ORDER.every((k) => parsed.includes(k))
        ) {
          return parsed;
        }
      }
    } catch {
      // Ignore malformed storage
    }
    return DEFAULT_GRID_ORDER;
  });

  const handleReorderWindow = useCallback(
    (sourceId: string, targetId: string) => {
      setGridOrder((prev) => {
        const fromIdx = prev.indexOf(sourceId);
        const toIdx = prev.indexOf(targetId);
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return prev;
        const next = [...prev];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        try {
          window.localStorage.setItem(
            "lawndart-grid-order",
            JSON.stringify(next)
          );
        } catch {
          // Ignore storage quota errors
        }
        return next;
      });
    },
    []
  );

  const handleSpanChange = useCallback((id: string, next: GridSpan) => {
    setGridLayout((prev) => {
      const cur = prev[id];
      if (cur && cur.cols === next.cols && cur.rows === next.rows) return prev;
      const updated = { ...prev, [id]: next };
      try {
        window.localStorage.setItem(
          "lawndart-grid-layout",
          JSON.stringify(updated)
        );
      } catch {
        // Ignore storage quota errors
      }
      return updated;
    });
  }, []);
  const [theme, setTheme] = useState<"xp" | "dark">(() => {
    const saved = window.localStorage.getItem("lawndart-theme");
    return saved === "dark" ? "dark" : "xp";
  });
  const [wsConnected, setWsConnected] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    window.localStorage.setItem("lawndart-theme", theme);
    if (theme === "xp") {
      root.classList.add("theme-xp");
      root.classList.remove("dark");
    } else {
      root.classList.remove("theme-xp");
      root.classList.add("dark");
    }
  }, [theme]);
  const [scanning, setScanning] = useState(false);

  const [status, setStatus] = useState<SystemStatus>({
    rx_port: null,
    rx_connected: false,
    rx2_port: null,
    rx2_connected: false,
    tx_port: null,
    tx_connected: false,
    tx_name: null,
    available_ports: [],
    session_log_file: null,
    packet_count: 0,
    packet_loss: 0,
    rx2_packet_count: 0,
    rx2_packet_loss: 0,
    ground_stations: [],
    uplink_station_id: null,
    merged_packet_count: 0,
    merged_packet_loss: 0,
  });

  interface GsRfBuffer {
    timesSec: number[];
    rssi: number[];
    snr: number[];
    latestRssi: number | null;
    latestSnr: number | null;
    count: number;
    loss: number;
  }

  const [gsBuffers, setGsBuffers] = useState<Record<string, GsRfBuffer>>({});
  const gsBufRef = useRef<
    Record<
      string,
      {
        t0Ms: number | null;
        timesSec: number[];
        rssi: number[];
        snr: number[];
      }
    >
  >({});
  const [compareSlotA, setCompareSlotA] = useState<string | null>(null);
  const [compareSlotB, setCompareSlotB] = useState<string | null>(null);
  const compareSlotARef = useRef<string | null>(null);
  const compareSlotBRef = useRef<string | null>(null);
  const groundStationsRef = useRef<SystemStatus["ground_stations"]>([]);

  useEffect(() => {
    compareSlotARef.current = compareSlotA;
  }, [compareSlotA]);
  useEffect(() => {
    compareSlotBRef.current = compareSlotB;
  }, [compareSlotB]);
  useEffect(() => {
    groundStationsRef.current = status.ground_stations;
  }, [status.ground_stations]);

  const [buffers, setBuffers] = useState<SlidingBuffers>(EMPTY_BUFFERS);
  const [latestFrame, setLatestFrame] = useState<TelemetryFrame | null>(null);
  const [rx2Buffers, setRx2Buffers] = useState<{
    timesSec: number[];
    rssi: number[];
    snr: number[];
    latestRssi: number | null;
    latestSnr: number | null;
  }>({
    timesSec: [],
    rssi: [],
    snr: [],
    latestRssi: null,
    latestSnr: null,
  });
  const rx2BufRef = useRef<{
    t0Ms: number | null;
    timesSec: number[];
    rssi: number[];
    snr: number[];
  }>({
    t0Ms: null,
    timesSec: [],
    rssi: [],
    snr: [],
  });
  const [peakG, setPeakG] = useState<number>(0);
  const [packetRateHz, setPacketRateHz] = useState<number>(0);
  const [dumpProgress, setDumpProgress] = useState<DumpProgress | null>(null);
  const [standbyMode, setStandbyMode] = useState<StandbyOverrideMode>("auto");
  const [standbyBusy, setStandbyBusy] = useState(false);

  // Adaptive Frequency Hopping (AFH) live diagnostics state (merged + per-station)
  const createAfhAcc = () => ({
    nextId: 1,
    currentMask: 0xffff,
    currentCh: null as number | null,
    currentFreqMhz: null as number | null,
    currentMode: "AFH",
    totalHops: 0,
    lastPacketMs: null as number | null,
    hopTimestamps: [] as number[],
    recentHops: [] as AfhHopEvent[],
    perCh: AFH_CHANNELS_MHZ.map(() => ({
      hits: 0,
      sumRssi: 0,
      sumSnr: 0,
      minRssi: Infinity,
      maxRssi: -Infinity,
      lastRssi: null as number | null,
      lastSnr: null as number | null,
      lastSeenMs: null as number | null,
    })),
  });

  type AfhAcc = ReturnType<typeof createAfhAcc>;

  const updateAfhAcc = (
    afh: AfhAcc,
    frame: TelemetryFrame,
    nowPerf: number
  ): AfhLiveData | null => {
    if (typeof frame.ch !== "number" || frame.ch < 0 || frame.ch >= 16) {
      return null;
    }
    const freqMhz =
      typeof frame.freq === "number" ? frame.freq : AFH_CHANNELS_MHZ[frame.ch];
    const prevFreq = afh.currentFreqMhz;
    const jumpMhz =
      prevFreq !== null ? Math.round((freqMhz - prevFreq) * 10) / 10 : null;
    const mode = frame.mode === "RECOVERY" ? "RECOVERY" : "AFH";
    if (typeof frame.mask === "number" && frame.mask > 0) {
      afh.currentMask = frame.mask & 0xffff;
    }
    afh.currentCh = frame.ch;
    afh.currentFreqMhz = freqMhz;
    afh.currentMode = mode;
    afh.totalHops++;
    afh.lastPacketMs = frame.ts;
    afh.hopTimestamps.push(nowPerf);
    while (
      afh.hopTimestamps.length > 0 &&
      nowPerf - afh.hopTimestamps[0] > 2000
    ) {
      afh.hopTimestamps.shift();
    }

    const chAcc = afh.perCh[frame.ch];
    chAcc.hits++;
    chAcc.sumRssi += frame.rssi;
    chAcc.sumSnr += frame.snr;
    chAcc.minRssi = Math.min(chAcc.minRssi, frame.rssi);
    chAcc.maxRssi = Math.max(chAcc.maxRssi, frame.rssi);
    chAcc.lastRssi = frame.rssi;
    chAcc.lastSnr = frame.snr;
    chAcc.lastSeenMs = frame.ts;

    afh.recentHops.push({
      id: afh.nextId++,
      pkt: frame.pkt,
      tsMs: frame.ts,
      arrivalPerfMs: nowPerf,
      ch: frame.ch,
      freqMhz,
      jumpMhz,
      rssi: frame.rssi,
      snr: frame.snr,
      mask: typeof frame.mask === "number" ? frame.mask : afh.currentMask,
      mode,
    });
    if (afh.recentHops.length > AFH_MAX_RECENT_HOPS) {
      afh.recentHops = afh.recentHops.slice(-AFH_MAX_RECENT_HOPS);
    }

    return {
      channels: AFH_CHANNELS_MHZ.map((f, idx) => {
        const st = afh.perCh[idx];
        return {
          ch: idx,
          freqMhz: f,
          hopOrder: AFH_HOP_SEQUENCE.indexOf(idx),
          active: (afh.currentMask & (1 << idx)) !== 0,
          hits: st.hits,
          lastRssi: st.lastRssi,
          avgRssi: st.hits > 0 ? st.sumRssi / st.hits : null,
          minRssi: st.hits > 0 ? st.minRssi : null,
          maxRssi: st.hits > 0 ? st.maxRssi : null,
          lastSnr: st.lastSnr,
          avgSnr: st.hits > 0 ? st.sumSnr / st.hits : null,
          lastSeenMs: st.lastSeenMs,
        };
      }),
      recentHops: [...afh.recentHops],
      currentCh: afh.currentCh,
      currentFreqMhz: afh.currentFreqMhz,
      currentMask: afh.currentMask,
      activeCount: countMaskBits(afh.currentMask),
      currentMode: afh.currentMode,
      totalHops: afh.totalHops,
      hopRateHz: afh.hopTimestamps.length / 2.0,
      lastPacketMs: afh.lastPacketMs,
    };
  };

  const afhRef = useRef<AfhAcc>(createAfhAcc());
  const stationAfhRefs = useRef<Record<string, AfhAcc>>({});
  const [afhData, setAfhData] = useState<AfhLiveData>(() =>
    createEmptyAfhLiveData()
  );
  const [stationAfhMap, setStationAfhMap] = useState<Record<string, AfhLiveData>>({});
  const [rxAfhStatuses, setRxAfhStatuses] = useState<Record<string, RxAfhStatus>>({});
  const [rxAfhStatus, setRxAfhStatus] = useState<RxAfhStatus | null>(null);
  const [lastLoraAck, setLastLoraAck] = useState<LoraAckEvent | null>(null);
  const [loraDumpState, setLoraDumpState] = useState<LoraDumpState>({
    active: false,
    chunkIdx: 0,
    totalChunks: 0,
    recordsRead: 0,
    percent: 0,
    filename: null,
    aborted: false,
    completed: false,
  });

  // Quaternion AHRS state (Mahony PI + Fusion accel gating + stationary gyro-bias rejection)
  const [attitude, setAttitude] = useState<{
    pitch: number;
    roll: number;
    quat: { w: number; x: number; y: number; z: number };
  }>({
    pitch: 0,
    roll: 0,
    quat: { w: 1, x: 0, y: 0, z: 0 },
  });
  const ahrsRef = useRef<ImuAhrsFilter>(new ImuAhrsFilter());

  // Antenna A/B comparison state (60s sliding window + matched-packet delta)
  const emptyStats = (): RxChannelStats => ({
    latestRssi: null,
    latestSnr: null,
    avgRssi: null,
    minRssi: null,
    maxRssi: null,
    avgSnr: null,
    count: 0,
    loss: 0,
  });

  const antennaRef = useRef({
    t0Perf: performance.now(),
    timesSec: [] as number[],
    rssiA: [] as (number | null)[],
    rssiB: [] as (number | null)[],
    snrA: [] as (number | null)[],
    snrB: [] as (number | null)[],
    sumRssiA: 0,
    sumSnrA: 0,
    countA: 0,
    lossA: 0,
    minRssiA: Infinity,
    maxRssiA: -Infinity,
    latestRssiA: null as number | null,
    latestSnrA: null as number | null,
    sumRssiB: 0,
    sumSnrB: 0,
    countB: 0,
    lossB: 0,
    minRssiB: Infinity,
    maxRssiB: -Infinity,
    latestRssiB: null as number | null,
    latestSnrB: null as number | null,
    pktMapA: new Map<number, { rssi: number; snr: number }>(),
    pktMapB: new Map<number, { rssi: number; snr: number }>(),
    matchedCount: 0,
    sumDeltaRssi: 0,
    sumDeltaSnr: 0,
  });

  const [antennaData, setAntennaData] = useState<AntennaCompareData>({
    timesSec: [],
    rssiA: [],
    rssiB: [],
    snrA: [],
    snrB: [],
    statsA: emptyStats(),
    statsB: emptyStats(),
    matchedCount: 0,
    avgDeltaRssi: null,
    avgDeltaSnr: null,
  });

  const recordAntennaPacket = useCallback(
    (channel: "A" | "B", frame: TelemetryFrame, loss: number) => {
      const st = antennaRef.current;
      const tSec = (performance.now() - st.t0Perf) / 1000.0;

      if (channel === "A") {
        st.countA++;
        st.lossA = loss;
        st.sumRssiA += frame.rssi;
        st.sumSnrA += frame.snr;
        st.minRssiA = Math.min(st.minRssiA, frame.rssi);
        st.maxRssiA = Math.max(st.maxRssiA, frame.rssi);
        st.latestRssiA = frame.rssi;
        st.latestSnrA = frame.snr;
        st.pktMapA.set(frame.pkt, { rssi: frame.rssi, snr: frame.snr });
        if (st.pktMapA.size > 200) {
          const firstKey = st.pktMapA.keys().next().value;
          if (firstKey !== undefined) st.pktMapA.delete(firstKey);
        }
        const peer = st.pktMapB.get(frame.pkt);
        if (peer) {
          st.matchedCount++;
          st.sumDeltaRssi += peer.rssi - frame.rssi;
          st.sumDeltaSnr += peer.snr - frame.snr;
        }
        st.timesSec.push(tSec);
        st.rssiA.push(frame.rssi);
        st.rssiB.push(st.latestRssiB);
        st.snrA.push(frame.snr);
        st.snrB.push(st.latestSnrB);
      } else {
        st.countB++;
        st.lossB = loss;
        st.sumRssiB += frame.rssi;
        st.sumSnrB += frame.snr;
        st.minRssiB = Math.min(st.minRssiB, frame.rssi);
        st.maxRssiB = Math.max(st.maxRssiB, frame.rssi);
        st.latestRssiB = frame.rssi;
        st.latestSnrB = frame.snr;
        st.pktMapB.set(frame.pkt, { rssi: frame.rssi, snr: frame.snr });
        if (st.pktMapB.size > 200) {
          const firstKey = st.pktMapB.keys().next().value;
          if (firstKey !== undefined) st.pktMapB.delete(firstKey);
        }
        const peer = st.pktMapA.get(frame.pkt);
        if (peer) {
          st.matchedCount++;
          st.sumDeltaRssi += frame.rssi - peer.rssi;
          st.sumDeltaSnr += frame.snr - peer.snr;
        }
        st.timesSec.push(tSec);
        st.rssiA.push(st.latestRssiA);
        st.rssiB.push(frame.rssi);
        st.snrA.push(st.latestSnrA);
        st.snrB.push(frame.snr);
      }

      const cutoff = tSec - 60.0;
      let trim = 0;
      while (trim < st.timesSec.length && st.timesSec[trim] < cutoff) trim++;
      if (trim > 0) {
        st.timesSec = st.timesSec.slice(trim);
        st.rssiA = st.rssiA.slice(trim);
        st.rssiB = st.rssiB.slice(trim);
        st.snrA = st.snrA.slice(trim);
        st.snrB = st.snrB.slice(trim);
      }

      setAntennaData({
        timesSec: [...st.timesSec],
        rssiA: [...st.rssiA],
        rssiB: [...st.rssiB],
        snrA: [...st.snrA],
        snrB: [...st.snrB],
        statsA: {
          latestRssi: st.latestRssiA,
          latestSnr: st.latestSnrA,
          avgRssi: st.countA > 0 ? st.sumRssiA / st.countA : null,
          minRssi: st.countA > 0 ? st.minRssiA : null,
          maxRssi: st.countA > 0 ? st.maxRssiA : null,
          avgSnr: st.countA > 0 ? st.sumSnrA / st.countA : null,
          count: st.countA,
          loss: st.lossA,
        },
        statsB: {
          latestRssi: st.latestRssiB,
          latestSnr: st.latestSnrB,
          avgRssi: st.countB > 0 ? st.sumRssiB / st.countB : null,
          minRssi: st.countB > 0 ? st.minRssiB : null,
          maxRssi: st.countB > 0 ? st.maxRssiB : null,
          avgSnr: st.countB > 0 ? st.sumSnrB / st.countB : null,
          count: st.countB,
          loss: st.lossB,
        },
        matchedCount: st.matchedCount,
        avgDeltaRssi:
          st.matchedCount > 0 ? st.sumDeltaRssi / st.matchedCount : null,
        avgDeltaSnr:
          st.matchedCount > 0 ? st.sumDeltaSnr / st.matchedCount : null,
      });
    },
    []
  );

  const t0MsRef = useRef<number | null>(null);
  const arrivalTimesRef = useRef<number[]>([]);
  const buffersRef = useRef<SlidingBuffers>({
    timesSec: [],
    ax: [],
    ay: [],
    az: [],
    gTotal: [],
    gx: [],
    gy: [],
    gz: [],
    rssi: [],
    snr: [],
  });

  const handleTelemetry = useCallback((frame: TelemetryFrame) => {
    const nowPerf = performance.now();
    const arrivals = arrivalTimesRef.current;
    arrivals.push(nowPerf);
    while (arrivals.length > 0 && nowPerf - arrivals[0] > 2000) {
      arrivals.shift();
    }
    setPacketRateHz(arrivals.length / 2.0);

    if (t0MsRef.current === null || frame.ts < t0MsRef.current) {
      t0MsRef.current = frame.ts;
    }
    const tSec = (frame.ts - t0MsRef.current) / 1000.0;
    const gMag = Math.sqrt(
      frame.ax * frame.ax + frame.ay * frame.ay + frame.az * frame.az
    );

    setPeakG((prev) => (gMag > prev ? gMag : prev));
    setLatestFrame(frame);

    // Update live merged AFH diagnostics whenever channel info is present
    const nextAfh = updateAfhAcc(afhRef.current, frame, nowPerf);
    if (nextAfh) {
      setAfhData(nextAfh);
    }

    // Remap IMU axes (IMU -X = Rocket Nose Up/+Z) into right-handed Rocket Body Frame:
    // Rocket +X = IMU +Z, Rocket +Y = IMU +Y, Rocket +Z (Nose) = IMU -X
    const rAx = frame.az;
    const rAy = frame.ay;
    const rAz = -frame.ax;
    const rGx = frame.gz;
    const rGy = frame.gy;
    const rGz = -frame.gx;

    // Quaternion AHRS update (no gimbal lock, stationary bias rejection, accel gating)
    const euler = ahrsRef.current.update(
      frame.ts,
      rAx,
      rAy,
      rAz,
      rGx,
      rGy,
      rGz
    );
    setAttitude({
      pitch: euler.pitch,
      roll: euler.roll,
      quat: euler.quat,
    });

    // Append to 30-second sliding window
    const buf = buffersRef.current;
    buf.timesSec.push(tSec);
    buf.ax.push(frame.ax);
    buf.ay.push(frame.ay);
    buf.az.push(frame.az);
    buf.gTotal.push(gMag);
    buf.gx.push(frame.gx);
    buf.gy.push(frame.gy);
    buf.gz.push(frame.gz);
    buf.rssi.push(frame.rssi);
    buf.snr.push(frame.snr);

    const cutoff = tSec - SLIDING_WINDOW_SEC;
    let trimIdx = 0;
    while (trimIdx < buf.timesSec.length && buf.timesSec[trimIdx] < cutoff) {
      trimIdx++;
    }
    if (trimIdx > 0) {
      buf.timesSec = buf.timesSec.slice(trimIdx);
      buf.ax = buf.ax.slice(trimIdx);
      buf.ay = buf.ay.slice(trimIdx);
      buf.az = buf.az.slice(trimIdx);
      buf.gTotal = buf.gTotal.slice(trimIdx);
      buf.gx = buf.gx.slice(trimIdx);
      buf.gy = buf.gy.slice(trimIdx);
      buf.gz = buf.gz.slice(trimIdx);
      buf.rssi = buf.rssi.slice(trimIdx);
      buf.snr = buf.snr.slice(trimIdx);
    }

    setBuffers({
      timesSec: [...buf.timesSec],
      ax: [...buf.ax],
      ay: [...buf.ay],
      az: [...buf.az],
      gTotal: [...buf.gTotal],
      gx: [...buf.gx],
      gy: [...buf.gy],
      gz: [...buf.gz],
      rssi: [...buf.rssi],
      snr: [...buf.snr],
    });
  }, []);

  // WebSocket connection with automatic reconnect
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${window.location.host}/ws/telemetry`);

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!disposed) {
          reconnectTimer = window.setTimeout(connect, 1500);
        }
      };

      ws.onerror = () => {
        ws?.close();
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "status" && msg.data) {
            const nextStatus = msg.data as SystemStatus;
            setStatus(nextStatus);
            if (Array.isArray(nextStatus.ground_stations)) {
              const afhSeed: Record<string, RxAfhStatus> = {};
              for (const gs of nextStatus.ground_stations) {
                if (gs.afh_status) {
                  afhSeed[gs.station_id] = gs.afh_status;
                }
              }
              if (Object.keys(afhSeed).length > 0) {
                setRxAfhStatuses((prev) => ({ ...prev, ...afhSeed }));
              }
            }
          } else if (msg.type === "gs_telem" && msg.data) {
            const sid = String(msg.station_id ?? msg.data.gs ?? "GS-1");
            const frame = msg.data as TelemetryFrame;
            const pktCount = msg.stats?.packet_count ?? 0;
            const pktLoss = msg.stats?.packet_loss ?? 0;
            const nowPerf = performance.now();

            // Update per-station AFH stats
            if (!stationAfhRefs.current[sid]) {
              stationAfhRefs.current[sid] = createAfhAcc();
            }
            const nextStationAfh = updateAfhAcc(
              stationAfhRefs.current[sid],
              frame,
              nowPerf
            );
            if (nextStationAfh) {
              setStationAfhMap((prev) => ({ ...prev, [sid]: nextStationAfh }));
            }

            // Update per-station RF sliding window buffers
            if (!gsBufRef.current[sid]) {
              gsBufRef.current[sid] = {
                t0Ms: null,
                timesSec: [],
                rssi: [],
                snr: [],
              };
            }
            const gb = gsBufRef.current[sid];
            if (gb.t0Ms === null || frame.ts < gb.t0Ms) gb.t0Ms = frame.ts;
            const gt = (frame.ts - gb.t0Ms) / 1000.0;
            gb.timesSec.push(gt);
            gb.rssi.push(frame.rssi);
            gb.snr.push(frame.snr);
            const gCut = gt - SLIDING_WINDOW_SEC;
            let gTrim = 0;
            while (gTrim < gb.timesSec.length && gb.timesSec[gTrim] < gCut) {
              gTrim++;
            }
            if (gTrim > 0) {
              gb.timesSec = gb.timesSec.slice(gTrim);
              gb.rssi = gb.rssi.slice(gTrim);
              gb.snr = gb.snr.slice(gTrim);
            }
            setGsBuffers((prev) => ({
              ...prev,
              [sid]: {
                timesSec: [...gb.timesSec],
                rssi: [...gb.rssi],
                snr: [...gb.snr],
                latestRssi: frame.rssi,
                latestSnr: frame.snr,
                count: pktCount,
                loss: pktLoss,
              },
            }));

            // Feed selected AntennaCompare slots
            const stations = groundStationsRef.current;
            const effA =
              compareSlotARef.current ?? stations[0]?.station_id ?? null;
            const effB =
              compareSlotBRef.current ?? stations[1]?.station_id ?? null;
            if (effA && sid === effA) {
              recordAntennaPacket("A", frame, pktLoss);
            } else if (effB && sid === effB) {
              recordAntennaPacket("B", frame, pktLoss);
            }

            // Update live station counts in status
            setStatus((prev) => ({
              ...prev,
              ground_stations: prev.ground_stations.map((gs) =>
                gs.station_id === sid
                  ? {
                      ...gs,
                      packet_count: pktCount,
                      packet_loss: pktLoss,
                      latest_rssi: frame.rssi,
                      latest_snr: frame.snr,
                      latest_ch: frame.ch ?? gs.latest_ch,
                      latest_freq: frame.freq ?? gs.latest_freq,
                      latest_mode: frame.mode ?? gs.latest_mode,
                    }
                  : gs
              ),
              ...(stations[0]?.station_id === sid
                ? { packet_count: pktCount, packet_loss: pktLoss }
                : {}),
              ...(stations[1]?.station_id === sid
                ? { rx2_packet_count: pktCount, rx2_packet_loss: pktLoss }
                : {}),
            }));
          } else if (msg.type === "telem" && msg.data) {
            handleTelemetry(msg.data as TelemetryFrame);
            if (msg.stats) {
              setStatus((prev) => ({
                ...prev,
                merged_packet_count: msg.stats.packet_count,
                merged_packet_loss: msg.stats.packet_loss,
              }));
            }
          } else if (msg.type === "telem_rx2" && msg.data) {
            const f2 = msg.data as TelemetryFrame;
            const b2 = rx2BufRef.current;
            if (b2.t0Ms === null || f2.ts < b2.t0Ms) b2.t0Ms = f2.ts;
            const t2 = (f2.ts - b2.t0Ms) / 1000.0;
            b2.timesSec.push(t2);
            b2.rssi.push(f2.rssi);
            b2.snr.push(f2.snr);
            const cut2 = t2 - SLIDING_WINDOW_SEC;
            let trim2 = 0;
            while (trim2 < b2.timesSec.length && b2.timesSec[trim2] < cut2) {
              trim2++;
            }
            if (trim2 > 0) {
              b2.timesSec = b2.timesSec.slice(trim2);
              b2.rssi = b2.rssi.slice(trim2);
              b2.snr = b2.snr.slice(trim2);
            }
            setRx2Buffers({
              timesSec: [...b2.timesSec],
              rssi: [...b2.rssi],
              snr: [...b2.snr],
              latestRssi: f2.rssi,
              latestSnr: f2.snr,
            });
          } else if (msg.type === "dump_progress") {
            setDumpProgress({
              records_read: msg.records_read,
              total_records: msg.total_records,
              percent: msg.percent,
            });
          } else if (msg.type === "rx_afh" && msg.data) {
            const parsed = msg.data as RxAfhStatus;
            const sid = String(msg.station_id ?? parsed.name ?? "GS-1");
            setRxAfhStatus(parsed);
            setRxAfhStatuses((prev) => ({ ...prev, [sid]: parsed }));
          } else if (msg.type === "lora_ack" && msg.data) {
            setLastLoraAck(msg.data as LoraAckEvent);
          } else if (msg.type === "lora_dump_progress") {
            setLoraDumpState({
              active: true,
              chunkIdx: msg.chunk_idx ?? 0,
              totalChunks: msg.total_chunks ?? 0,
              recordsRead: msg.records_read ?? 0,
              percent: msg.percent ?? 0,
              filename: msg.filename ?? null,
              aborted: false,
              completed: false,
            });
          } else if (msg.type === "lora_dump_done") {
            setLoraDumpState((prev) => ({
              active: false,
              chunkIdx: msg.chunks ?? prev.chunkIdx,
              totalChunks: msg.total ?? prev.totalChunks,
              recordsRead: msg.records_written ?? prev.recordsRead,
              percent: msg.aborted ? prev.percent : 100,
              filename: msg.filename ?? prev.filename,
              aborted: Boolean(msg.aborted),
              completed: true,
            }));
          }
        } catch {
          // Ignore malformed JSON frames
        }
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [handleTelemetry, recordAntennaPacket]);

  // Periodic rate decay when packets stop arriving
  useEffect(() => {
    const id = window.setInterval(() => {
      const nowPerf = performance.now();
      const arrivals = arrivalTimesRef.current;
      while (arrivals.length > 0 && nowPerf - arrivals[0] > 2000) {
        arrivals.shift();
      }
      setPacketRateHz(arrivals.length / 2.0);
    }, 500);
    return () => clearInterval(id);
  }, []);

  const handleSelectRxPort = async (device: string | null) => {
    const res = await fetch("/api/ports/rx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device }),
    });
    if (res.ok) {
      setStatus(await res.json());
    }
  };

  const handleSelectRx2Port = async (device: string | null) => {
    const res = await fetch("/api/ports/rx2", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device }),
    });
    if (res.ok) {
      setStatus(await res.json());
    }
  };

  const handleSelectUplinkStation = async (stationId: string | null) => {
    const res = await fetch("/api/ports/gs/uplink", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ station_id: stationId }),
    });
    if (res.ok) {
      setStatus(await res.json());
    }
  };

  const handleResetAntennaBenchmark = () => {
    const st = antennaRef.current;
    st.t0Perf = performance.now();
    st.timesSec = [];
    st.rssiA = [];
    st.rssiB = [];
    st.snrA = [];
    st.snrB = [];
    st.sumRssiA = 0;
    st.sumSnrA = 0;
    st.countA = 0;
    st.lossA = 0;
    st.minRssiA = Infinity;
    st.maxRssiA = -Infinity;
    st.latestRssiA = null;
    st.latestSnrA = null;
    st.sumRssiB = 0;
    st.sumSnrB = 0;
    st.countB = 0;
    st.lossB = 0;
    st.minRssiB = Infinity;
    st.maxRssiB = -Infinity;
    st.latestRssiB = null;
    st.latestSnrB = null;
    st.pktMapA.clear();
    st.pktMapB.clear();
    st.matchedCount = 0;
    st.sumDeltaRssi = 0;
    st.sumDeltaSnr = 0;
    setAntennaData({
      timesSec: [],
      rssiA: [],
      rssiB: [],
      snrA: [],
      snrB: [],
      statsA: emptyStats(),
      statsB: emptyStats(),
      matchedCount: 0,
      avgDeltaRssi: null,
      avgDeltaSnr: null,
    });
  };

  const handleScanPorts = async () => {
    setScanning(true);
    try {
      const res = await fetch("/api/ports/scan", { method: "POST" });
      if (res.ok) {
        setStatus(await res.json());
      }
    } finally {
      setScanning(false);
    }
  };

  const handleZeroAttitude = () => {
    ahrsRef.current.zero();
    setAttitude({
      pitch: 0,
      roll: 0,
      quat: { w: 1, x: 0, y: 0, z: 0 },
    });
  };

  const handleResetAfh = () => {
    afhRef.current = createAfhAcc();
    stationAfhRefs.current = {};
    setAfhData(createEmptyAfhLiveData());
    setStationAfhMap({});
  };

  const handleStandbyModeChange = async (mode: StandbyOverrideMode) => {
    setStandbyBusy(true);
    try {
      const res = await fetch("/api/tx/standby", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      if (res.ok) {
        setStandbyMode(mode);
      }
    } finally {
      setStandbyBusy(false);
    }
  };

  const accelSeries: SeriesConfig[] = useMemo(
    () => [
      { label: "|G| Mag", stroke: "#facc15", width: 2.2 },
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

  const accelData = useMemo<uPlot.AlignedData>(
    () => [
      buffers.timesSec,
      buffers.gTotal,
      buffers.ax,
      buffers.ay,
      buffers.az,
    ],
    [buffers]
  );

  const gyroData = useMemo<uPlot.AlignedData>(
    () => [buffers.timesSec, buffers.gx, buffers.gy, buffers.gz],
    [buffers]
  );

  const currentG = latestFrame
    ? Math.sqrt(
        latestFrame.ax ** 2 + latestFrame.ay ** 2 + latestFrame.az ** 2
      )
    : 0;

  return (
    <div className="min-h-screen bg-[#0B0F19] text-slate-100">
      <TopStatusBar
        status={status}
        wsConnected={wsConnected}
        packetRateHz={packetRateHz}
        vbat={latestFrame?.vbat ?? null}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onSelectRxPort={handleSelectRxPort}
        onScanPorts={handleScanPorts}
        scanning={scanning}
        standbyMode={standbyMode}
        onStandbyModeChange={handleStandbyModeChange}
        standbyBusy={standbyBusy}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "xp" ? "dark" : "xp"))}
      />

      <main className="mx-auto max-w-[1600px] p-4">
        {activeTab === "live" ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-4 md:grid-flow-dense">
            {gridOrder.map((winId) => {
              let content: React.ReactNode = null;
              if (winId === "rf1") {
                const gs1 = status.ground_stations[0];
                const b1 = gs1 ? gsBuffers[gs1.station_id] : undefined;
                content = (
                  <RfLinkHealthCard
                    title={
                      gs1
                        ? `RF Link — ${gs1.name}`
                        : "RF Link — GS-1 (Waiting)"
                    }
                    portLabel={gs1?.device ?? status.rx_port}
                    timesSec={b1?.timesSec ?? buffers.timesSec}
                    rssiHistory={b1?.rssi ?? buffers.rssi}
                    snrHistory={b1?.snr ?? buffers.snr}
                    latestRssi={
                      b1?.latestRssi ?? gs1?.latest_rssi ?? latestFrame?.rssi ?? null
                    }
                    latestSnr={
                      b1?.latestSnr ?? gs1?.latest_snr ?? latestFrame?.snr ?? null
                    }
                    packetCount={b1?.count ?? gs1?.packet_count ?? status.packet_count}
                    sessionLogFile={gs1?.session_log_file ?? status.session_log_file}
                  />
                );
              } else if (winId === "rf2") {
                const gs2 = status.ground_stations[1];
                const b2 = gs2 ? gsBuffers[gs2.station_id] : undefined;
                content = (
                  <RfLinkHealthCard
                    title={
                      gs2
                        ? `RF Link — ${gs2.name}`
                        : "RF Link — GS-2 (Waiting)"
                    }
                    portLabel={gs2?.device ?? status.rx2_port}
                    timesSec={b2?.timesSec ?? rx2Buffers.timesSec}
                    rssiHistory={b2?.rssi ?? rx2Buffers.rssi}
                    snrHistory={b2?.snr ?? rx2Buffers.snr}
                    latestRssi={
                      b2?.latestRssi ?? gs2?.latest_rssi ?? rx2Buffers.latestRssi
                    }
                    latestSnr={
                      b2?.latestSnr ?? gs2?.latest_snr ?? rx2Buffers.latestSnr
                    }
                    packetCount={
                      b2?.count ?? gs2?.packet_count ?? status.rx2_packet_count
                    }
                    sessionLogFile={
                      gs2?.session_log_file ??
                      (status.rx2_connected ? "session_GS-2_*.csv" : null)
                    }
                  />
                );
              } else if (winId === "attitude") {
                content = (
                  <AttitudeVisualizer
                    pitchDeg={attitude.pitch}
                    rollDeg={attitude.roll}
                    quat={attitude.quat}
                    gTotal={currentG}
                    onZero={handleZeroAttitude}
                  />
                );
              } else if (winId === "accel") {
                content = (
                  <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Flame className="h-4 w-4 text-amber-400" />
                        <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-300">
                          Acceleration &amp; Total G-Force (30s Window)
                        </h2>
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 font-mono text-xs font-bold tabular-nums text-amber-300">
                          PEAK-G: {peakG.toFixed(2)} g
                        </span>
                        <button
                          type="button"
                          onClick={() => setPeakG(0)}
                          title="Reset Peak-G Hold"
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/70 px-2 py-0.5 font-mono text-[10px] text-slate-300 hover:border-slate-600"
                        >
                          <RotateCcw className="h-3 w-3" />
                          RESET
                        </button>
                      </div>
                    </div>

                    <UPlotChart
                      data={accelData}
                      series={accelSeries}
                      height={240}
                      fillHeight
                    />
                  </section>
                );
              } else if (winId === "gyro") {
                content = (
                  <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
                    <div className="mb-2 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Gauge className="h-4 w-4 text-purple-400" />
                        <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-300">
                          Angular Velocity (deg/s — 30s Window)
                        </h2>
                      </div>

                      {latestFrame && (
                        <div className="flex gap-3 font-mono text-[11px] tabular-nums text-slate-400">
                          <span>Gx: {latestFrame.gx.toFixed(1)}</span>
                          <span>Gy: {latestFrame.gy.toFixed(1)}</span>
                          <span>Gz: {latestFrame.gz.toFixed(1)}</span>
                        </div>
                      )}
                    </div>

                    <UPlotChart
                      data={gyroData}
                      series={gyroSeries}
                      height={230}
                      fillHeight
                    />
                  </section>
                );
              }

              return (
                <GridWindow
                  key={winId}
                  id={winId}
                  span={gridLayout[winId] ?? { cols: 2, rows: 1 }}
                  onSpanChange={handleSpanChange}
                  onReorder={handleReorderWindow}
                >
                  {content}
                </GridWindow>
              );
            })}
            {status.ground_stations.slice(2).map((gs) => {
              const gb = gsBuffers[gs.station_id];
              return (
                <GridWindow
                  key={`extra-${gs.station_id}`}
                  id={`rf-${gs.station_id}`}
                  span={{ cols: 2, rows: 1 }}
                  onSpanChange={() => {}}
                  onReorder={() => {}}
                >
                  <RfLinkHealthCard
                    title={`RF Link — ${gs.name}`}
                    portLabel={gs.device}
                    timesSec={gb?.timesSec ?? []}
                    rssiHistory={gb?.rssi ?? []}
                    snrHistory={gb?.snr ?? []}
                    latestRssi={gb?.latestRssi ?? gs.latest_rssi}
                    latestSnr={gb?.latestSnr ?? gs.latest_snr}
                    packetCount={gb?.count ?? gs.packet_count}
                    sessionLogFile={gs.session_log_file}
                  />
                </GridWindow>
              );
            })}
          </div>
        ) : activeTab === "dev" ? (
          <DeveloperAfhPage
            status={status}
            afhData={afhData}
            stationAfhMap={stationAfhMap}
            rxAfhStatus={rxAfhStatus}
            rxAfhStatuses={rxAfhStatuses}
            latestRecCh={latestFrame?.rec_ch ?? null}
            latestArmed={latestFrame?.armed === 1}
            lastLoraAck={lastLoraAck}
            loraDumpState={loraDumpState}
            antennaData={antennaData}
            compareSlotA={
              compareSlotA ?? status.ground_stations[0]?.station_id ?? null
            }
            compareSlotB={
              compareSlotB ?? status.ground_stations[1]?.station_id ?? null
            }
            onSelectCompareA={(sid) => {
              setCompareSlotA(sid);
              handleResetAntennaBenchmark();
            }}
            onSelectCompareB={(sid) => {
              setCompareSlotB(sid);
              handleResetAntennaBenchmark();
            }}
            onSelectUplink={handleSelectUplinkStation}
            onSelectRx1={handleSelectRxPort}
            onSelectRx2={handleSelectRx2Port}
            onResetAntenna={handleResetAntennaBenchmark}
            onReset={handleResetAfh}
          />
        ) : (
          <FlashManager
            txConnected={status.tx_connected}
            txPort={status.tx_port}
            dumpProgress={dumpProgress}
          />
        )}
      </main>
    </div>
  );
};

export default App;
