// `kenburns`: a slow, linear zoom or pan on a still picture. The measurement is
// a fit over the motion series: a linear scale ramp with a rigid background.
// Anything that only roughly moves is `not-rigid`, never a Ken Burns claim.
import { makeRecord } from '../record.mjs';

const MIN_COVERAGE = 0.8;
const MAX_RESIDUAL = 0.6;
const MIN_R2 = 0.98;
const MIN_PAIRS = 3;
const MIN_ZOOM = 0.005;
const MIN_PAN = 2;
const MIN_ROTATION = 0.5;

const R2 = (x) => Math.round(x * 100) / 100;
const R4 = (x) => Math.round(x * 10000) / 10000;

/**
 * @param {number[]} values
 */
function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Least-squares line y = a + b·x with R².
 * @param {number[]} xs
 * @param {number[]} ys
 */
function fitLine(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return { slope: 0, intercept: ys[0] ?? 0, r2: 0 };
  const mx = xs.reduce((sum, x) => sum + x, 0) / n;
  const my = ys.reduce((sum, y) => sum + y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  if (sxx <= 1e-12) return { slope: 0, intercept: my, r2: syy <= 1e-12 ? 1 : 0 };
  const slope = sxy / sxx;
  if (syy <= 1e-12) return { slope, intercept: my, r2: 1 };
  return { slope, intercept: my - slope * mx, r2: (sxy * sxy) / (sxx * syy) };
}

/**
 * @typedef {{
 *   index: number, t0: number, t1: number, frames: number, analysisWidth: number,
 *   tracked: boolean,
 *   pairs: { t:number, dt:number, scale:number, rotation:number, vx:number, vy:number, inlierRatio:number, residualPx:number }[]
 * }} ShotMotion
 */

/**
 * @param {ShotMotion} shot
 */
function fitShot(shot) {
  const pairs = shot.pairs;
  const xs = pairs.map((pair) => pair.t - pairs[0].t);
  // Per-pair transforms are relative to the previous frame: integrate them into
  // cumulative scale and centre position before fitting a line over the shot.
  const scales = [];
  const xsPos = [];
  const ysPos = [];
  let scale = 1;
  let px = 0;
  let py = 0;
  for (const pair of pairs) {
    scale *= pair.scale;
    px += pair.vx * pair.dt;
    py += pair.vy * pair.dt;
    scales.push(scale);
    xsPos.push(px);
    ysPos.push(py);
  }
  const zoom = fitLine(xs, scales);
  const panX = fitLine(xs, xsPos);
  const panY = fitLine(xs, ysPos);
  // Distance from the start is linear for a pan in any direction; fitting each
  // axis separately would call a horizontal pan "non-linear" on the still axis.
  const panPath = fitLine(xs, xsPos.map((x, i) => Math.hypot(x, ysPos[i])));
  const panPxPerSec = Math.hypot(panX.slope, panY.slope);
  let panError = 0;
  for (let i = 0; i < pairs.length; i++) {
    panError += (xsPos[i] - (panX.intercept + panX.slope * xs[i])) ** 2;
    panError += (ysPos[i] - (panY.intercept + panY.slope * xs[i])) ** 2;
  }
  const panRmse = pairs.length ? Math.sqrt(panError / (pairs.length * 2)) : 0;
  const rotationDegPerSec = median(pairs.map((pair) => (pair.rotation / pair.dt) * (180 / Math.PI)));
  const trackingResidual = median(pairs.map((pair) => pair.residualPx));
  const residualPx = Math.max(trackingResidual, panRmse);
  const inlierRatio = median(pairs.map((pair) => pair.inlierRatio));
  const expected = Math.max(1, shot.frames - 1);
  const coverage = Math.min(1, pairs.length / expected);
  const staticShot =
    Math.abs(zoom.slope) < MIN_ZOOM && panPxPerSec < MIN_PAN && Math.abs(rotationDegPerSec) < MIN_ROTATION;
  // A pan fit through positions that barely move is noise, not a bad line.
  const r2 = Math.min(zoom.r2, panPxPerSec >= MIN_PAN ? panPath.r2 : 1);
  return {
    pairs,
    zoomPerSec: zoom.slope,
    r2,
    panPxPerSec,
    panDirDeg: pairs.length ? (Math.atan2(panY.slope, panX.slope) * 180) / Math.PI : 0,
    rotationDegPerSec,
    residualPx,
    inlierRatio,
    coverage,
    staticShot,
    rigid:
      !staticShot &&
      inlierRatio >= 0.5 &&
      coverage >= MIN_COVERAGE &&
      residualPx <= MAX_RESIDUAL &&
      r2 >= MIN_R2,
  };
}

export const kenburnsCapability = {
  id: 'kenburns',
  version: 1,
  inputs: ['frame'],
  outputs: ['kenburns'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['missing-motion', 'not-rigid', 'insufficient-motion'],
  deps: ['motion'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const series = ctx.derived.get('video.motion.series');
    if (!Array.isArray(series)) {
      return [
        makeRecord(ctx, {
          cap: kenburnsCapability,
          confidence: 'unsupported',
          warnings: ['missing-motion'],
        }),
      ];
    }
    /** @type {import('../../schema/evidence.mjs').EvidenceRecord[]} */
    const records = [];
    for (const raw of series) {
      const shot = /** @type {ShotMotion} */ (raw);
      const target = { type: /** @type {const} */ ('shot'), shot: shot.index, t0: shot.t0, t1: shot.t1 };
      const duration = R2(shot.t1 - shot.t0);
      if (!shot.tracked || shot.pairs.length < MIN_PAIRS) {
        records.push(
          makeRecord(ctx, {
            cap: kenburnsCapability,
            confidence: 'unverified',
            target,
            key: `s${shot.index}`,
            m: { pairs: shot.pairs.length },
            warnings: ['insufficient-motion'],
          }),
        );
        continue;
      }
      const fit = fitShot(shot);
      if (fit.staticShot) {
        records.push(
          makeRecord(ctx, {
            cap: kenburnsCapability,
            confidence: 'estimated',
            target,
            key: `s${shot.index}`,
            m: { pairs: fit.pairs.length, coverage: R2(fit.coverage), residualPx: R2(fit.residualPx) },
            md: {
              zoomPerSec: R4(fit.zoomPerSec),
              panPxPerSec: R2(fit.panPxPerSec),
              panDirDeg: R2(fit.panDirDeg),
              rotationDegPerSec: R2(fit.rotationDegPerSec),
              duration,
            },
            l: { motion: 'static' },
          }),
        );
        continue;
      }
      records.push(
        makeRecord(ctx, {
          cap: kenburnsCapability,
          confidence: fit.rigid ? 'model' : 'estimated',
          target,
          key: `s${shot.index}`,
          m: {
            pairs: fit.pairs.length,
            coverage: R2(fit.coverage),
            residualPx: R2(fit.residualPx),
            r2: R4(fit.r2),
          },
          md: {
            zoomPerSec: R4(fit.zoomPerSec),
            panPxPerSec: R2(fit.panPxPerSec),
            panDirDeg: R2(fit.panDirDeg),
            rotationDegPerSec: R2(fit.rotationDegPerSec),
            duration,
            residualPx: R2(fit.residualPx),
            coverage: R2(fit.coverage),
          },
          l: { motion: fit.rigid ? 'ken-burns' : 'not-rigid' },
          warnings: fit.rigid ? [] : ['not-rigid'],
        }),
      );
    }
    return records;
  },
};
