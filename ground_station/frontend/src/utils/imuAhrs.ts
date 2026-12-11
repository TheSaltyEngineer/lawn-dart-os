/**
 * 6-DOF Quaternion AHRS with Stationary Gyro-Bias Rejection & Acceleration Gating
 *
 * Combines:
 *  - Mahony PI quaternion complementary filter (singularity-free SO(3) integration + Ki bias)
 *  - x-io Fusion acceleration magnitude gating (rejects linear thrust / freefall)
 *  - VQF-style stationary rest detection (rapidly zeros LSM6DS3 gyro bias on the pad)
 */

export interface Quaternion {
  w: number;
  x: number;
  y: number;
  z: number;
}

export interface AttitudeEulerDeg {
  pitch: number;
  roll: number;
  yaw: number;
  quat: Quaternion;
  earthQuat: Quaternion;
  gyroBiasNormDps: number;
  isStationary: boolean;
  accelGated: boolean;
}

const DEG_TO_RAD = Math.PI / 180.0;
const RAD_TO_DEG = 180.0 / Math.PI;

/**
 * 2nd-order Butterworth Biquad Low-Pass Filter (-40 dB/decade rolloff).
 * Cleans high-frequency MEMS thermal noise without phase distortion in the passband.
 */
class BiquadLowPass {
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private primed = false;

  constructor(cutoffHz: number, sampleRateHz: number) {
    const omega = (2.0 * Math.PI * cutoffHz) / sampleRateHz;
    const sn = Math.sin(omega);
    const cs = Math.cos(omega);
    const alpha = sn / Math.SQRT2; // Q = 1/sqrt(2) -> maximally flat Butterworth
    const a0 = 1.0 + alpha;

    this.b0 = ((1.0 - cs) * 0.5) / a0;
    this.b1 = (1.0 - cs) / a0;
    this.b2 = this.b0;
    this.a1 = (-2.0 * cs) / a0;
    this.a2 = (1.0 - alpha) / a0;
  }

  public reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
    this.primed = false;
  }

  public process(x: number): number {
    if (!this.primed) {
      this.x1 = this.x2 = this.y1 = this.y2 = x;
      this.primed = true;
      return x;
    }
    const y =
      this.b0 * x +
      this.b1 * this.x1 +
      this.b2 * this.x2 -
      this.a1 * this.y1 -
      this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

export class ImuAhrsFilter {
  // Orientation quaternion (world -> body)
  private qw = 1;
  private qx = 0;
  private qy = 0;
  private qz = 0;

  // Tare / reference inverse quaternion for user "ZERO" button
  private refW = 1;
  private refX = 0;
  private refY = 0;
  private refZ = 0;

  // Learned gyroscope bias (rad/s)
  private biasX = 0;
  private biasY = 0;
  private biasZ = 0;

  // Mahony PI integral error term
  private intX = 0;
  private intY = 0;
  private intZ = 0;

  private lastTsMs: number | null = null;
  private initialized = false;
  private stationarySamples = 0;
  private stillStreak = 0;
  private prevRawRoll: number | null = null;
  private unwrappedRoll = 0;

  // Tuning parameters
  private readonly kp = 2.5; // Proportional gravity correction gain
  private readonly ki = 0.12; // Integral gyro-bias learning gain

  // 2nd-order Butterworth LPFs (3.5 Hz cutoff at 20 Hz sample rate) for accel denoising
  private readonly lpfAx = new BiquadLowPass(3.5, 20.0);
  private readonly lpfAy = new BiquadLowPass(3.5, 20.0);
  private readonly lpfAz = new BiquadLowPass(3.5, 20.0);

  public reset(): void {
    this.qw = 1;
    this.qx = 0;
    this.qy = 0;
    this.qz = 0;
    this.refW = 1;
    this.refX = 0;
    this.refY = 0;
    this.refZ = 0;
    this.biasX = 0;
    this.biasY = 0;
    this.biasZ = 0;
    this.intX = 0;
    this.intY = 0;
    this.intZ = 0;
    this.lastTsMs = null;
    this.initialized = false;
    this.stationarySamples = 0;
    this.stillStreak = 0;
    this.prevRawRoll = null;
    this.unwrappedRoll = 0;
    this.lpfAx.reset();
    this.lpfAy.reset();
    this.lpfAz.reset();
  }

  /**
   * Captures the current attitude as the zero reference (conjugate quaternion).
   */
  public zero(): void {
    this.refW = this.qw;
    this.refX = -this.qx;
    this.refY = -this.qy;
    this.refZ = -this.qz;
    this.prevRawRoll = null;
    this.unwrappedRoll = 0;
    this.lpfAx.reset();
    this.lpfAy.reset();
    this.lpfAz.reset();
  }

  /**
   * Updates the filter with a new 6-DOF IMU sample.
   * @param tsMs  Sensor timestamp in milliseconds
   * @param ax    Accel X (g)
   * @param ay    Accel Y (g)
   * @param az    Accel Z (g)
   * @param gxDps Gyro X (deg/s)
   * @param gyDps Gyro Y (deg/s)
   * @param gzDps Gyro Z (deg/s)
   */
  public update(
    tsMs: number,
    ax: number,
    ay: number,
    az: number,
    gxDps: number,
    gyDps: number,
    gzDps: number
  ): AttitudeEulerDeg {
    // Denoise accelerometer with 2nd-order Butterworth Biquad LPF
    const fAx = this.lpfAx.process(ax);
    const fAy = this.lpfAy.process(ay);
    const fAz = this.lpfAz.process(az);
    const aNorm = Math.sqrt(fAx * fAx + fAy * fAy + fAz * fAz);
    const gNormDps = Math.sqrt(gxDps * gxDps + gyDps * gyDps + gzDps * gzDps);

    // Initialize orientation directly from gravity on first valid sample
    if (!this.initialized && aNorm > 0.2) {
      const pitch0 = Math.atan2(-fAx, Math.sqrt(fAy * fAy + fAz * fAz));
      const roll0 = Math.atan2(fAy, fAz);
      this.setFromEulerRad(roll0, pitch0, 0);
      this.initialized = true;
      this.lastTsMs = tsMs;
      return this.getEulerDeg(false, false);
    }

    let dt = 0.05;
    if (this.lastTsMs !== null && tsMs > this.lastTsMs) {
      dt = Math.min(0.25, (tsMs - this.lastTsMs) / 1000.0);
    }
    this.lastTsMs = tsMs;

    let gx = gxDps * DEG_TO_RAD;
    let gy = gyDps * DEG_TO_RAD;
    let gz = gzDps * DEG_TO_RAD;

    // 1. Stationary rest detection: rapidly learn & remove static gyro bias.
    // Require 8 consecutive still samples (~0.4s) before declaring ZUPT stationary
    // so vertical translation inflection points (where |a| crosses 1g) don't zero velocity mid-motion.
    const rawStill = gNormDps < 2.5 && Math.abs(aNorm - 1.0) < 0.035;
    if (rawStill) {
      this.stillStreak++;
      this.stationarySamples++;
      const alpha = this.stationarySamples <= 30 ? 0.2 : 0.02;
      this.biasX += alpha * (gx - this.biasX);
      this.biasY += alpha * (gy - this.biasY);
      this.biasZ += alpha * (gz - this.biasZ);
    } else {
      this.stillStreak = 0;
    }
    const isStationary = this.stillStreak >= 8;

    // Subtract learned stationary bias
    gx -= this.biasX;
    gy -= this.biasY;
    gz -= this.biasZ;

    // Deadband residual noise when stationary so yaw/pitch/roll cannot walk
    let isTrulyStill = false;
    if (isStationary) {
      const deadbandRad = 0.35 * DEG_TO_RAD;
      if (Math.abs(gx) < deadbandRad) gx = 0;
      if (Math.abs(gy) < deadbandRad) gy = 0;
      if (Math.abs(gz) < deadbandRad) gz = 0;
      isTrulyStill = gx === 0 && gy === 0 && gz === 0;
    }

    // 2. ZUPT Stationary Lock: once bias has converged and sensor is motionless,
    // freeze orientation updates so MEMS thermal noise cannot cause micro-drift.
    const accelError = Math.abs(aNorm - 1.0);
    const accelGated = aNorm < 0.2 || accelError > 0.25;

    if (isTrulyStill && this.stationarySamples > 15 && !accelGated) {
      return this.getEulerDeg(isStationary, accelGated);
    }

    if (!accelGated) {
      // Smooth weight: 1.0 at 1g, tapering to 0.0 at ±0.25g
      const weight = 1.0 - accelError / 0.25;

      // Normalize denoised acceleration
      const invA = 1.0 / aNorm;
      const nax = fAx * invA;
      const nay = fAy * invA;
      const naz = fAz * invA;

      // Estimated gravity direction from current quaternion
      const vx = 2.0 * (this.qx * this.qz - this.qw * this.qy);
      const vy = 2.0 * (this.qw * this.qx + this.qy * this.qz);
      const vz =
        this.qw * this.qw -
        this.qx * this.qx -
        this.qy * this.qy +
        this.qz * this.qz;

      // Cross-product orientation error (measured x estimated)
      const ex = nay * vz - naz * vy;
      const ey = naz * vx - nax * vz;
      const ez = nax * vy - nay * vx;

      // Integral feedback for residual dynamic gyro bias
      this.intX += this.ki * weight * ex * dt;
      this.intY += this.ki * weight * ey * dt;
      this.intZ += this.ki * weight * ez * dt;

      // Apply PI correction to angular rate
      gx += this.kp * weight * ex + this.intX;
      gy += this.kp * weight * ey + this.intY;
      gz += this.kp * weight * ez + this.intZ;
    }

    // 3. Quaternion strapdown integration
    const halfDt = 0.5 * dt;
    const dqw = (-this.qx * gx - this.qy * gy - this.qz * gz) * halfDt;
    const dqx = (this.qw * gx + this.qy * gz - this.qz * gy) * halfDt;
    const dqy = (this.qw * gy - this.qx * gz + this.qz * gx) * halfDt;
    const dqz = (this.qw * gz + this.qx * gy - this.qy * gx) * halfDt;

    this.qw += dqw;
    this.qx += dqx;
    this.qy += dqy;
    this.qz += dqz;

    // Normalize quaternion
    const qInvNorm =
      1.0 /
      Math.sqrt(
        this.qw * this.qw +
          this.qx * this.qx +
          this.qy * this.qy +
          this.qz * this.qz
      );
    this.qw *= qInvNorm;
    this.qx *= qInvNorm;
    this.qy *= qInvNorm;
    this.qz *= qInvNorm;

    return this.getEulerDeg(isStationary, accelGated);
  }

  private setFromEulerRad(roll: number, pitch: number, yaw: number): void {
    const cr = Math.cos(roll * 0.5);
    const sr = Math.sin(roll * 0.5);
    const cp = Math.cos(pitch * 0.5);
    const sp = Math.sin(pitch * 0.5);
    const cy = Math.cos(yaw * 0.5);
    const sy = Math.sin(yaw * 0.5);

    this.qw = cr * cp * cy + sr * sp * sy;
    this.qx = sr * cp * cy - cr * sp * sy;
    this.qy = cr * sp * cy + sr * cp * sy;
    this.qz = cr * cp * sy - sr * sp * cy;
  }

  private getEulerDeg(
    isStationary: boolean,
    accelGated: boolean
  ): AttitudeEulerDeg {
    // Apply tare reference: q_rel = q_ref * q
    const rw =
      this.refW * this.qw -
      this.refX * this.qx -
      this.refY * this.qy -
      this.refZ * this.qz;
    const rx =
      this.refW * this.qx +
      this.refX * this.qw +
      this.refY * this.qz -
      this.refZ * this.qy;
    const ry =
      this.refW * this.qy -
      this.refX * this.qz +
      this.refY * this.qw +
      this.refZ * this.qx;
    const rz =
      this.refW * this.qz +
      this.refX * this.qy -
      this.refY * this.qx +
      this.refZ * this.qw;

    const sinrCosp = 2.0 * (rw * rx + ry * rz);
    const cosrCosp = 1.0 - 2.0 * (rx * rx + ry * ry);
    const rawRoll = Math.atan2(sinrCosp, cosrCosp) * RAD_TO_DEG;

    // Unwrap roll across ±180° so CSS rotation never snaps back 360°
    if (this.prevRawRoll === null) {
      this.unwrappedRoll = rawRoll;
    } else {
      let delta = rawRoll - this.prevRawRoll;
      if (delta > 180.0) delta -= 360.0;
      else if (delta < -180.0) delta += 360.0;
      this.unwrappedRoll += delta;
    }
    this.prevRawRoll = rawRoll;
    const roll = this.unwrappedRoll;

    const sinp = 2.0 * (rw * ry - rz * rx);
    const pitch =
      (Math.abs(sinp) >= 1.0
        ? Math.sign(sinp) * (Math.PI / 2.0)
        : Math.asin(sinp)) * RAD_TO_DEG;

    const sinyCosp = 2.0 * (rw * rz + rx * ry);
    const cosyCosp = 1.0 - 2.0 * (ry * ry + rz * rz);
    const yaw = Math.atan2(sinyCosp, cosyCosp) * RAD_TO_DEG;

    const biasNormDps =
      Math.sqrt(
        this.biasX * this.biasX +
          this.biasY * this.biasY +
          this.biasZ * this.biasZ
      ) * RAD_TO_DEG;

    return {
      pitch,
      roll,
      yaw,
      quat: { w: rw, x: rx, y: ry, z: rz },
      earthQuat: { w: this.qw, x: this.qx, y: this.qy, z: this.qz },
      gyroBiasNormDps: biasNormDps,
      isStationary,
      accelGated,
    };
  }
}
