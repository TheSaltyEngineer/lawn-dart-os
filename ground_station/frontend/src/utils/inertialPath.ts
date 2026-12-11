import { ImuAhrsFilter, type Quaternion } from "./imuAhrs";

export interface ReplayFrame {
  tSec: number;
  x: number; // East (m)
  y: number; // Altitude / Up (m)
  z: number; // North (m)
  speed: number;
  quat: Quaternion;
}

export interface ReconstructedFlight {
  filename: string;
  frames: ReplayFrame[];
  maxAltitude: number;
  totalDistance: number;
  durationSec: number;
}

const G_TO_MPS2 = 9.80665;

/**
 * Post-flight 3D trajectory reconstruction from 100 Hz (or 20 Hz) IMU CSV logs.
 * Uses Earth-frame quaternion rotation, calibrated rest gravity, trapezoidal integration,
 * and acausal linear velocity drift removal between flight start and end.
 */
export function reconstructFlightPathFromCsv(
  filename: string,
  text: string
): ReconstructedFlight {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 3) {
    return {
      filename,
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
  }

  const header = lines[0].split(",").map((h) => h.trim());
  const isSession = header[0] === "received_iso";

  interface RawSample {
    tSec: number;
    linEx: number;
    linEy: number;
    linEz: number;
    linMag: number;
    quat: Quaternion;
  }

  const ahrs = new ImuAhrsFilter();
  const samples: RawSample[] = [];
  let t0Ms: number | null = null;

  // First pass: run AHRS & collect Earth-frame acceleration
  let restGravSum = 0;
  let restGravCount = 0;
  const rawEarth: {
    tSec: number;
    exG: number;
    eyG: number;
    ezG: number;
    aNorm: number;
    quat: Quaternion;
  }[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",");
    if (cols.length < 8) continue;

    const tsMs = parseFloat(isSession ? cols[2] : cols[0]);
    const ax = parseFloat(isSession ? cols[3] : cols[1]);
    const ay = parseFloat(isSession ? cols[4] : cols[2]);
    const az = parseFloat(isSession ? cols[5] : cols[3]);
    const gx = parseFloat(isSession ? cols[6] : cols[4]);
    const gy = parseFloat(isSession ? cols[7] : cols[5]);
    const gz = parseFloat(isSession ? cols[8] : cols[6]);

    if (Number.isNaN(tsMs) || Number.isNaN(ax)) continue;
    if (t0Ms === null) t0Ms = tsMs;

    // Rocket Body Frame: Rocket +Z (Nose) = IMU -X
    const rAx = az;
    const rAy = ay;
    const rAz = -ax;
    const rGx = gz;
    const rGy = gy;
    const rGz = -gx;

    const euler = ahrs.update(tsMs, rAx, rAy, rAz, rGx, rGy, rGz);
    const { w: qw, x: qx, y: qy, z: qz } = euler.earthQuat;

    // Rotate Rocket Z-up body accel into Earth Z-up frame
    const ix = qw * rAx + qy * rAz - qz * rAy;
    const iy = qw * rAy + qz * rAx - qx * rAz;
    const iz = qw * rAz + qx * rAy - qy * rAx;
    const iw = -qx * rAx - qy * rAy - qz * rAz;

    const exG = ix * qw + iw * -qx + iy * -qz - iz * -qy;
    const eyG = iy * qw + iw * -qy + iz * -qx - ix * -qz;
    const ezG = iz * qw + iw * -qz + ix * -qy - iy * -qx;

    const aNorm = Math.sqrt(rAx * rAx + rAy * rAy + rAz * rAz);
    if (Math.abs(aNorm - 1.0) < 0.04 && restGravCount < 50) {
      restGravSum += aNorm;
      restGravCount++;
    }

    rawEarth.push({
      tSec: (tsMs - t0Ms) / 1000.0,
      exG,
      eyG,
      ezG,
      aNorm,
      quat: euler.quat,
    });
  }

  if (rawEarth.length < 2) {
    return {
      filename,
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
  }

  const restGrav = restGravCount > 0 ? restGravSum / restGravCount : 1.0;

  for (const s of rawEarth) {
    const linEx = s.exG;
    const linEy = s.eyG;
    const linEz = s.ezG - restGrav;
    const linMag = Math.sqrt(linEx * linEx + linEy * linEy + linEz * linEz);
    samples.push({
      tSec: s.tSec,
      linEx,
      linEy,
      linEz,
      linMag,
      quat: s.quat,
    });
  }

  // Detect active motion window (first & last sample exceeding 0.04g linear accel)
  let startIdx = samples.findIndex((s) => s.linMag >= 0.04);
  let endIdx = -1;
  for (let i = samples.length - 1; i >= 0; i--) {
    if (samples[i].linMag >= 0.04) {
      endIdx = i;
      break;
    }
  }
  if (startIdx < 0 || endIdx <= startIdx) {
    startIdx = 0;
    endIdx = samples.length - 1;
  }

  // Second pass: trapezoidal integration of Earth accel -> velocity inside active window
  const n = samples.length;
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const vz = new Float64Array(n);

  for (let i = 1; i < n; i++) {
    if (i <= startIdx || i > endIdx) {
      vx[i] = 0;
      vy[i] = 0;
      vz[i] = 0;
      continue;
    }
    const dt = Math.min(0.25, Math.max(0.001, samples[i].tSec - samples[i - 1].tSec));
    const ax0 = samples[i - 1].linEx * G_TO_MPS2;
    const ax1 = samples[i].linEx * G_TO_MPS2;
    const ay0 = samples[i - 1].linEz * G_TO_MPS2; // Earth +Z -> Three.js +Y (Up)
    const ay1 = samples[i].linEz * G_TO_MPS2;
    const az0 = -samples[i - 1].linEy * G_TO_MPS2;
    const az1 = -samples[i].linEy * G_TO_MPS2;

    vx[i] = vx[i - 1] + 0.5 * (ax0 + ax1) * dt;
    vy[i] = vy[i - 1] + 0.5 * (ay0 + ay1) * dt;
    vz[i] = vz[i - 1] + 0.5 * (az0 + az1) * dt;
  }

  // Acausal linear velocity drift removal between startIdx and endIdx
  const spanT = Math.max(
    0.01,
    samples[endIdx].tSec - samples[startIdx].tSec
  );
  const endVx = vx[endIdx];
  const endVy = vy[endIdx];
  const endVz = vz[endIdx];

  for (let i = startIdx; i <= endIdx; i++) {
    const frac = (samples[i].tSec - samples[startIdx].tSec) / spanT;
    vx[i] -= endVx * frac;
    vy[i] -= endVy * frac;
    vz[i] -= endVz * frac;
  }

  // Third pass: trapezoidal integration of drift-corrected velocity -> 3D position
  const frames: ReplayFrame[] = [];
  let px = 0;
  let py = 0;
  let pz = 0;
  let maxAltitude = 0;
  let totalDistance = 0;

  frames.push({
    tSec: samples[0].tSec,
    x: 0,
    y: 0,
    z: 0,
    speed: 0,
    quat: samples[0].quat,
  });

  for (let i = 1; i < n; i++) {
    const dt = Math.min(0.25, Math.max(0.001, samples[i].tSec - samples[i - 1].tSec));
    const nx = px + 0.5 * (vx[i - 1] + vx[i]) * dt;
    const ny = py + 0.5 * (vy[i - 1] + vy[i]) * dt;
    const nz = pz + 0.5 * (vz[i - 1] + vz[i]) * dt;

    totalDistance += Math.hypot(nx - px, ny - py, nz - pz);
    px = nx;
    py = ny;
    pz = nz;
    if (py > maxAltitude) maxAltitude = py;

    frames.push({
      tSec: samples[i].tSec,
      x: px,
      y: py,
      z: pz,
      speed: Math.hypot(vx[i], vy[i], vz[i]),
      quat: samples[i].quat,
    });
  }

  return {
    filename,
    frames,
    maxAltitude,
    totalDistance,
    durationSec: samples[n - 1].tSec,
  };
}
