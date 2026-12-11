import React, { useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import {
  FileSpreadsheet,
  Maximize2,
  Navigation,
  Pause,
  Play,
  RotateCcw,
  Upload,
} from "lucide-react";
import type { LogFileInfo } from "../types";
import {
  reconstructFlightPathFromCsv,
  type ReconstructedFlight,
} from "../utils/inertialPath";

const EMPTY_FLIGHT: ReconstructedFlight = {
  filename: "No flight loaded",
  frames: [
    {
      tSec: 0,
      x: 0,
      y: 0,
      z: 0,
      speed: 0,
      quat: { w: 1, x: 0, y: 0, z: 0 },
    },
  ],
  maxAltitude: 0,
  totalDistance: 0,
  durationSec: 0,
};

export const FlightPath3D: React.FC = () => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [savedLogs, setSavedLogs] = useState<LogFileInfo[]>([]);
  const [selectedLog, setSelectedLog] = useState<string>("");
  const [flight, setFlight] = useState<ReconstructedFlight>(EMPTY_FLIGHT);

  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speedMult, setSpeedMult] = useState<number>(1);
  const [stlLoaded, setStlLoaded] = useState(false);

  const flightRef = useRef<ReconstructedFlight>(flight);
  const frameIdxRef = useRef<number>(frameIdx);
  const fitCameraFnRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    flightRef.current = flight;
  }, [flight]);

  useEffect(() => {
    frameIdxRef.current = frameIdx;
  }, [frameIdx]);

  // Fetch saved CSV logs on mount
  useEffect(() => {
    fetch("/api/logs")
      .then((r) => (r.ok ? r.json() : []))
      .then((list: LogFileInfo[]) => {
        setSavedLogs(list);
        // Prefer latest full 100 Hz flight dump if present, else latest session
        const preferred =
          list.find((l) => l.filename.startsWith("flight_full_")) ?? list[0];
        if (preferred) {
          handleLoadServerLog(preferred.filename);
        }
      })
      .catch(() => {});
  }, []);

  const applyCsvText = useCallback((filename: string, text: string) => {
    const parsed = reconstructFlightPathFromCsv(filename, text);
    setFlight(parsed);
    setFrameIdx(0);
    setPlaying(false);
    setTimeout(() => fitCameraFnRef.current?.(), 60);
  }, []);

  const handleLoadServerLog = useCallback(
    async (filename: string) => {
      setSelectedLog(filename);
      if (!filename) return;
      try {
        const res = await fetch(`/api/logs/${encodeURIComponent(filename)}`);
        if (!res.ok) return;
        const text = await res.text();
        applyCsvText(filename, text);
      } catch {
        // Ignore transient errors
      }
    },
    [applyCsvText]
  );

  const handleLocalFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSelectedLog("");
    const text = await file.text();
    applyCsvText(file.name, text);
  };

  // Playback timer
  useEffect(() => {
    if (!playing || flight.frames.length < 2) return;

    let raf = 0;
    let lastPerf = performance.now();
    let simTimeSec = flight.frames[frameIdxRef.current]?.tSec ?? 0;

    const tick = (now: number) => {
      const dtReal = Math.min(0.1, (now - lastPerf) / 1000.0);
      lastPerf = now;
      simTimeSec += dtReal * speedMult;

      const frames = flightRef.current.frames;
      if (simTimeSec >= flightRef.current.durationSec) {
        setFrameIdx(frames.length - 1);
        setPlaying(false);
        return;
      }

      // Advance index to match simTimeSec
      let idx = frameIdxRef.current;
      while (idx < frames.length - 1 && frames[idx + 1].tSec <= simTimeSec) {
        idx++;
      }
      if (idx !== frameIdxRef.current) {
        setFrameIdx(idx);
      }
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speedMult, flight]);

  // Three.js Scene with CM_Rocket_ASM.stl
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = container.clientWidth || 700;
    const height = container.clientHeight || 460;

    const scene = new THREE.Scene();

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.05, 5000);
    camera.position.set(2.2, 1.5, 2.6);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;

    scene.add(new THREE.AmbientLight(0x94a3b8, 1.1));
    const keyLight = new THREE.DirectionalLight(0xe0f2fe, 2.0);
    keyLight.position.set(5, 10, 6);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x22d3ee, 1.1);
    rimLight.position.set(-5, 3, -4);
    scene.add(rimLight);

    const grid = new THREE.GridHelper(20, 20, 0x1e293b, 0x0f172a);
    scene.add(grid);

    const axes = new THREE.AxesHelper(0.8);
    scene.add(axes);

    // Launch pad origin ring at (0, 0, 0)
    const padRing = new THREE.Mesh(
      new THREE.RingGeometry(0.14, 0.2, 32),
      new THREE.MeshBasicMaterial({
        color: 0x34d399,
        side: THREE.DoubleSide,
      })
    );
    padRing.rotation.x = -Math.PI / 2;
    padRing.position.y = 0.005;
    scene.add(padRing);

    const maxVerts = 12000;

    // Full path preview (dim)
    const fullGeo = new THREE.BufferGeometry();
    fullGeo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array(maxVerts * 3), 3)
    );
    fullGeo.setDrawRange(0, 0);
    const fullMat = new THREE.LineBasicMaterial({
      color: 0x1e3a5f,
      transparent: true,
      opacity: 0.6,
    });
    const fullLine = new THREE.Line(fullGeo, fullMat);
    fullLine.frustumCulled = false;
    scene.add(fullLine);

    // Active replay trail up to current slider time (bright cyan)
    const activeGeo = new THREE.BufferGeometry();
    activeGeo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array(maxVerts * 3), 3)
    );
    activeGeo.setDrawRange(0, 0);
    const activeMat = new THREE.LineBasicMaterial({ color: 0x22d3ee });
    const activeLine = new THREE.Line(activeGeo, activeMat);
    activeLine.frustumCulled = false;
    scene.add(activeLine);

    // Ground track shadow
    const shadowGeo = new THREE.BufferGeometry();
    shadowGeo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array(maxVerts * 3), 3)
    );
    shadowGeo.setDrawRange(0, 0);
    const shadowMat = new THREE.LineBasicMaterial({
      color: 0x475569,
      transparent: true,
      opacity: 0.55,
    });
    const shadowLine = new THREE.Line(shadowGeo, shadowMat);
    shadowLine.frustumCulled = false;
    scene.add(shadowLine);

    // Apogee peak marker
    const apogeeMarker = new THREE.Mesh(
      new THREE.SphereGeometry(0.05, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0xf59e0b })
    );
    apogeeMarker.visible = false;
    scene.add(apogeeMarker);

    // Rocket STL group (starts at (0, 0, 0) at t=0)
    const rocketGroup = new THREE.Group();
    scene.add(rocketGroup);

    const loader = new STLLoader();
    let stlMesh: THREE.Mesh | null = null;
    loader.load("/models/CM_Rocket_ASM.stl", (geometry) => {
      geometry.computeVertexNormals();
      geometry.computeBoundingBox();
      const bbox = geometry.boundingBox!;
      const center = new THREE.Vector3();
      bbox.getCenter(center);
      const size = new THREE.Vector3();
      bbox.getSize(size);
      const maxDim = Math.max(size.x, size.y, size.z) || 1;
      // Scale rocket to ~0.65m visual height so it looks proportional on the pad
      const scale = 0.65 / maxDim;

      // Put tail at Y=0 and keep true (0,0) centerline
      geometry.translate(0, 0, -bbox.min.z);

      const mat = new THREE.MeshPhysicalMaterial({
        color: 0x38bdf8,
        emissive: 0x082f49,
        emissiveIntensity: 0.35,
        metalness: 0.25,
        roughness: 0.35,
      });
      const mesh = new THREE.Mesh(geometry, mat);
      mesh.scale.setScalar(scale);
      mesh.rotation.x = -Math.PI / 2;
      rocketGroup.add(mesh);
      stlMesh = mesh;
      setStlLoaded(true);
    });

    fitCameraFnRef.current = () => {
      const frames = flightRef.current.frames;
      if (frames.length < 2) {
        controls.target.set(0, 0.3, 0);
        camera.position.set(2.0, 1.4, 2.4);
        controls.update();
        return;
      }
      const box = new THREE.Box3();
      for (const f of frames) {
        box.expandByPoint(new THREE.Vector3(f.x, f.y, f.z));
      }
      const center = new THREE.Vector3();
      box.getCenter(center);
      const size = new THREE.Vector3();
      box.getSize(size);
      const radius = Math.max(1.4, size.length() * 0.85);
      controls.target.copy(center);
      camera.position.set(
        center.x + radius,
        center.y + radius * 0.6,
        center.z + radius
      );
      controls.update();
    };

    const targetQuat = new THREE.Quaternion();
    let lastFlightRef: ReconstructedFlight | null = null;
    let rafId = 0;

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const curFlight = flightRef.current;
      const frames = curFlight.frames;

      // Upload full trajectory geometry only when loaded flight changes
      if (curFlight !== lastFlightRef) {
        lastFlightRef = curFlight;
        const count = Math.min(frames.length, maxVerts);
        const fAttr = fullGeo.getAttribute("position") as THREE.BufferAttribute;
        const aAttr = activeGeo.getAttribute(
          "position"
        ) as THREE.BufferAttribute;
        const sAttr = shadowGeo.getAttribute(
          "position"
        ) as THREE.BufferAttribute;

        let bestY = -Infinity;
        let bestFrame = frames[0];
        const step = frames.length > maxVerts ? frames.length / maxVerts : 1;

        for (let i = 0; i < count; i++) {
          const f = frames[Math.min(frames.length - 1, Math.floor(i * step))];
          fAttr.setXYZ(i, f.x, f.y, f.z);
          aAttr.setXYZ(i, f.x, f.y, f.z);
          sAttr.setXYZ(i, f.x, 0.01, f.z);
          if (f.y > bestY) {
            bestY = f.y;
            bestFrame = f;
          }
        }
        fAttr.needsUpdate = true;
        aAttr.needsUpdate = true;
        sAttr.needsUpdate = true;
        fullGeo.setDrawRange(0, count);
        shadowGeo.setDrawRange(0, count);

        if (count > 2 && bestY > 0.05) {
          apogeeMarker.visible = true;
          apogeeMarker.position.set(bestFrame.x, bestFrame.y, bestFrame.z);
        } else {
          apogeeMarker.visible = false;
        }
      }

      const idx = Math.min(frames.length - 1, Math.max(0, frameIdxRef.current));
      const drawCount =
        frames.length > maxVerts
          ? Math.floor((idx / frames.length) * maxVerts) + 1
          : idx + 1;
      activeGeo.setDrawRange(0, Math.max(1, drawCount));

      const f = frames[idx];
      if (f) {
        rocketGroup.position.set(f.x, f.y, f.z);
        const q = f.quat;
        targetQuat.set(q.x, q.z, -q.y, q.w).normalize();
        rocketGroup.quaternion.copy(targetQuat);
      }

      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        const h = Math.floor(entry.contentRect.height);
        if (w > 0 && h > 0) {
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
          renderer.setSize(w, h);
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      controls.dispose();
      fullGeo.dispose();
      fullMat.dispose();
      activeGeo.dispose();
      activeMat.dispose();
      shadowGeo.dispose();
      shadowMat.dispose();
      apogeeMarker.geometry.dispose();
      (apogeeMarker.material as THREE.Material).dispose();
      if (stlMesh) {
        stlMesh.geometry.dispose();
        (stlMesh.material as THREE.Material).dispose();
      }
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  const currentFrame =
    flight.frames[Math.min(flight.frames.length - 1, frameIdx)] ??
    EMPTY_FLIGHT.frames[0];

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Navigation className="h-4 w-4 text-cyan-400" />
            <div>
              <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-200">
                Post-Flight 3D Replay ({flight.filename})
              </h2>
              <p className="font-mono text-[10px] text-slate-500">
                100 Hz acausal trajectory reconstruction with CM_Rocket_ASM.stl
                starting at (0, 0, 0)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F19] px-2.5 py-1">
              <FileSpreadsheet className="h-3.5 w-3.5 text-slate-400" />
              <select
                aria-label="Select saved flight CSV"
                value={selectedLog}
                onChange={(e) => handleLoadServerLog(e.target.value)}
                className="bg-transparent font-mono text-xs text-slate-200 focus:outline-none"
              >
                <option value="" className="bg-slate-900">
                  Select Flight Log...
                </option>
                {savedLogs.slice(0, 15).map((l) => (
                  <option
                    key={l.filename}
                    value={l.filename}
                    className="bg-slate-900"
                  >
                    {l.filename}
                  </option>
                ))}
              </select>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40">
              <Upload className="h-3.5 w-3.5" />
              LOAD CSV
              <input
                type="file"
                accept=".csv"
                onChange={handleLocalFile}
                className="hidden"
              />
            </label>

            <button
              type="button"
              onClick={() => fitCameraFnRef.current?.()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-2.5 py-1.5 font-mono text-xs text-slate-200 transition hover:border-cyan-500/40 hover:text-cyan-300"
            >
              <Maximize2 className="h-3.5 w-3.5" />
              FIT FLIGHT
            </button>
          </div>
        </div>

        {/* Coordinate Readouts */}
        <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-6">
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
            <div className="font-mono text-[10px] text-slate-500">X (EAST)</div>
            <div className="font-mono text-sm font-bold tabular-nums text-rose-400">
              {currentFrame.x.toFixed(2)} m
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
            <div className="font-mono text-[10px] text-slate-500">
              Y (ALTITUDE)
            </div>
            <div className="font-mono text-sm font-bold tabular-nums text-emerald-400">
              {currentFrame.y.toFixed(2)} m
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
            <div className="font-mono text-[10px] text-slate-500">
              Z (NORTH)
            </div>
            <div className="font-mono text-sm font-bold tabular-nums text-sky-400">
              {currentFrame.z.toFixed(2)} m
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
            <div className="font-mono text-[10px] text-slate-500">APOGEE</div>
            <div className="font-mono text-sm font-bold tabular-nums text-amber-300">
              {flight.maxAltitude.toFixed(2)} m
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
            <div className="font-mono text-[10px] text-slate-500">SPEED</div>
            <div className="font-mono text-sm font-bold tabular-nums text-cyan-300">
              {currentFrame.speed.toFixed(2)} m/s
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0B0F19] p-2.5">
            <div className="font-mono text-[10px] text-slate-500">TIME</div>
            <div className="font-mono text-sm font-bold tabular-nums text-slate-200">
              {currentFrame.tSec.toFixed(2)} / {flight.durationSec.toFixed(2)} s
            </div>
          </div>
        </div>

        {/* 3D Trajectory Canvas */}
        <div className="relative h-[430px] w-full overflow-hidden rounded-lg border border-slate-800 bg-[#070B14]">
          <div ref={containerRef} className="h-full w-full" />
          {!stlLoaded && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#070B14]/70 font-mono text-xs text-cyan-300">
              LOADING CM_Rocket_ASM.stl...
            </div>
          )}
          <div className="pointer-events-none absolute bottom-2 left-3 font-mono text-[10px] text-slate-500">
            CYAN = REPLAY PATH • AMBER DOT = APOGEE • DRAG TO ORBIT / SCROLL TO
            ZOOM
          </div>
        </div>

        {/* Time Slider & Playback Controls */}
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-slate-800 bg-[#0B0F19] px-3 py-2.5">
          <button
            type="button"
            onClick={() => {
              if (frameIdx >= flight.frames.length - 1) {
                setFrameIdx(0);
              }
              setPlaying((p) => !p);
            }}
            disabled={flight.frames.length < 2}
            className="inline-flex items-center gap-1.5 rounded-md bg-cyan-500 px-3 py-1.5 font-mono text-xs font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:opacity-40"
          >
            {playing ? (
              <>
                <Pause className="h-3.5 w-3.5" />
                PAUSE
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5" />
                PLAY
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              setFrameIdx(0);
            }}
            title="Reset to t = 0"
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1.5 font-mono text-xs text-slate-300 hover:border-cyan-500/40"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            0s
          </button>

          <input
            type="range"
            aria-label="Flight replay time slider"
            min={0}
            max={Math.max(0, flight.frames.length - 1)}
            value={frameIdx}
            onChange={(e) => {
              setPlaying(false);
              setFrameIdx(Number(e.target.value));
            }}
            className="h-1.5 flex-1 cursor-pointer accent-cyan-400"
          />

          <div className="flex items-center gap-1 font-mono text-[10px]">
            {[0.25, 0.5, 1, 2, 4].map((mult) => (
              <button
                key={mult}
                type="button"
                onClick={() => setSpeedMult(mult)}
                className={`rounded px-1.5 py-1 font-semibold transition ${
                  speedMult === mult
                    ? "bg-cyan-500/20 text-cyan-300"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {mult}x
              </button>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
};
