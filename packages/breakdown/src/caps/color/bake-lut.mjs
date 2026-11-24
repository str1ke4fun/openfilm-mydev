// `bakeLut`: sample the tree onto a 3D grid and measure interpolation error.
// The LUT is a leaf; the tree remains the source of truth.
import { LookTreeSchema } from '../../schema/look.mjs';
import { R3, R4 } from './common.mjs';
import { deltaE00, rgbToLab } from '../../evaluator/reference.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {number[]} data
 * @param {number} size
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number[]} out
 */
function lutAt(data, size, r, g, b, out) {
  const pos = (v) => Math.min(1, Math.max(0, v)) * (size - 1);
  const rf = pos(r);
  const gf = pos(g);
  const bf = pos(b);
  const r0 = Math.min(size - 2, Math.floor(rf));
  const g0 = Math.min(size - 2, Math.floor(gf));
  const b0 = Math.min(size - 2, Math.floor(bf));
  const fr = rf - r0;
  const fg = gf - g0;
  const fb = bf - b0;
  for (let c = 0; c < 3; c++) {
    let acc = 0;
    for (let dr = 0; dr < 2; dr++) {
      for (let dg = 0; dg < 2; dg++) {
        for (let db = 0; db < 2; db++) {
          const w = (dr ? fr : 1 - fr) * (dg ? fg : 1 - fg) * (db ? fb : 1 - fb);
          if (!w) continue;
          acc += w * data[(((r0 + dr) * size + (g0 + dg)) * size + (b0 + db)) * 3 + c];
        }
      }
    }
    out[c] = acc;
  }
  return out;
}

/**
 * @param {import('../../schema/look.mjs').LookTree} tree
 * @param {import('../../providers/types.mjs').Evaluator} evaluator
 * @param {number} size
 */
export function bakeLut(tree, evaluator, size = 17) {
  const data = new Array(size ** 3 * 3);
  const out = [0, 0, 0];
  for (let ri = 0; ri < size; ri++) {
    for (let gi = 0; gi < size; gi++) {
      for (let bi = 0; bi < size; bi++) {
        evaluator.apply(tree, [ri / (size - 1), gi / (size - 1), bi / (size - 1)], out);
        const idx = ((ri * size + gi) * size + bi) * 3;
        data[idx] = out[0];
        data[idx + 1] = out[1];
        data[idx + 2] = out[2];
      }
    }
  }
  const lines = [`TITLE "${tree.id}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1', ''];
  for (let i = 0; i < size ** 3; i++) {
    lines.push(`${data[i * 3].toFixed(6)} ${data[i * 3 + 1].toFixed(6)} ${data[i * 3 + 2].toFixed(6)}`);
  }
  const text = `${lines.join('\n')}\n`;

  const lutOut = [0, 0, 0];
  const treeOut = [0, 0, 0];
  let sum = 0;
  let max = 0;
  const probes = 512;
  for (let i = 0; i < probes; i++) {
    const r = (i * 0.61803398875) % 1;
    const g = (i * 0.75487766625) % 1;
    const b = (i * 0.56984029099) % 1;
    lutAt(data, size, r, g, b, lutOut);
    evaluator.apply(tree, [r, g, b], treeOut);
    const l1 = rgbToLab(lutOut[0], lutOut[1], lutOut[2]);
    const l2 = rgbToLab(treeOut[0], treeOut[1], treeOut[2]);
    const d = deltaE00(l1.L, l1.a, l1.b, l2.L, l2.a, l2.b);
    sum += d;
    if (d > max) max = d;
  }
  return {
    size,
    bytes: new TextEncoder().encode(text).length,
    meanDE: R3(sum / probes),
    maxDE: R3(max),
    entries: size ** 3,
  };
}

export const bakeLutCapability = {
  id: 'bakeLut',
  version: 1,
  inputs: ['look-tree'],
  outputs: ['lut'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['missing-tree'],
  deps: ['fitTree'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const raw = ctx.params.tree ?? ctx.derived.get('color.tree');
    if (!raw) throw new Error('bakeLut needs params.tree or a prior fitTree run');
    const tree = /** @type {import('../../schema/look.mjs').LookTree} */ (LookTreeSchema.parse(raw));
    const size = Number(ctx.params.size ?? 17);
    const result = bakeLut(tree, ctx.evaluator, size);
    return [
      makeRecord(ctx, {
        cap: bakeLutCapability,
        confidence: 'model',
        m: result,
        warnings: result.meanDE > 0.5 ? ['lut-tail-error-high'] : undefined,
      }),
    ];
  },
};
