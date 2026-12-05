// @ts-check
/**
 * A look template: `looks/templates/<slug>/look-template.json` (SPEC-015), a manifest whose `tree` is the only truth —
 * an array of `openfilm.look` v1 nodes, each one what a grade is made of in OpenColorIO's Common Transform Format:
 * `matrix`, `cdl`, `tone`, `rgbCurve`, `hueCurve`, `lut1d`, `lut3d`. A template compiles to a CTF file
 * (`looks/look-<slug>-<pct>.ctf`, or `looks/filter-look-<slug>-<pct>.ctf` for the screen's variant); the CTF is a
 * product, the tree is what a person edits and what an extraction from a reference writes.
 *
 * Strength is interpolated in the parameters of the tree, not in its output: a CDL slopes toward 1, its offset toward
 * 0, a curve's points toward the identity, a table's entries toward their input; 0 is the identity and 1 the template
 * as it is. The node fields hold the same units as the CTF writer takes for CDL, curves, tables and a matrix; a tone
 * zone holds an amount (0: as it is), which the writer adds to 1.
 *
 * A `kind=screen` template is the subset a page or a still can draw (SPEC.md, page-grade.mjs): a matrix, a CDL, a 1D
 * table, per-channel curves. Anything else is refused when the manifest is read, not skipped when it is drawn.
 */
import { createHash } from 'node:crypto';
import { LOOKS } from './chain.mjs';
import { cdlXml, hueCurveXml, lut1dXml, lut3dXml, matrixXml, newCtf, rgbCurveXml, setOp, toneXml } from './edit.mjs';
import { pageStages } from './page-grade.mjs';

/** The manifest version this module reads. */
export const LOOK_VERSION = 1;
/** The node types of a look tree (SPEC-015 §5.1). */
export const NODE_TYPES = /** @type {const} */ (['matrix', 'cdl', 'tone', 'rgbCurve', 'hueCurve', 'lut1d', 'lut3d']);
/** What a `kind=screen` tree may hold: an op a page draws exactly (a matrix as a mix, the rest as curves). */
const SCREEN_TYPES = new Set(['matrix', 'cdl', 'lut1d', 'rgbCurve']);
/** The tone zones, and their names in a CTF file. */
const TONE_ZONES = /** @type {const} */ (['blacks', 'shadows', 'midtones', 'highlights', 'whites']);
/** The hue curves, by the node's key (edit.mjs writes each as its own element). */
const HUE_KEYS = /** @type {const} */ (['hueHue', 'hueSat', 'hueLum', 'lumSat', 'satSat', 'lumLum', 'satLum', 'hueFx']);
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NODE_NAME = /^[A-Za-z0-9_.-]+$/;
const IDENTITY_MATRIX = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const MAX_LUT1D = 300000, MAX_LUT3D = 129;
/** An operation's CF element name, for what a page leaves out (page-grade.mjs works in op types). */
const ELEMENT_OF = /** @type {Record<string, string>} */ ({
  matrix: 'Matrix', range: 'Range', log: 'Log', exponent: 'Exponent', cdl: 'ASC_CDL', exposureContrast: 'ExposureContrast',
  gradingPrimary: 'GradingPrimary', gradingTone: 'GradingTone', gradingRGBCurve: 'GradingRGBCurve',
  gradingHueCurve: 'GradingHueCurve', fixedFunction: 'FixedFunction', lut1d: 'LUT1D', lut3d: 'LUT3D',
});

/** @type {(v: unknown) => v is number} */
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
/** @param {unknown} v @param {number} n @param {string} what @returns {number[]} */
const nums = (v, n, what) => {
  if (!Array.isArray(v) || v.length !== n || !v.every(isNum)) throw new Error(`${what} must be ${n} numbers`);
  return v.map(Number);
};
/** @param {unknown} v @param {string} what @returns {Record<string, any>} */
const objectOf = (v, what) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what} must be an object`);
  return /** @type {Record<string, any>} */ (v);
};

/** @param {Record<string, any>} raw @param {string} what @returns {{ points: [number, number][], slopes?: number[] }} */
function curveOf(raw, what) {
  objectOf(raw, what);
  const points = raw.points;
  if (!Array.isArray(points) || points.length < 2) throw new Error(`${what} needs at least two control points`);
  const out = points.map((/** @type {unknown} */ p, /** @type {number} */ i) => {
    if (!Array.isArray(p) || p.length < 2 || !isNum(p[0]) || !isNum(p[1])) throw new Error(`${what} point ${i} is not x y`);
    return /** @type {[number, number]} */ ([p[0], p[1]]);
  });
  const slopes = raw.slopes === undefined ? undefined : nums(raw.slopes, out.length, `${what} slopes`);
  return { points: out, ...(slopes ? { slopes } : {}) };
}

/** A tone zone's amount: a number for all three channels (and the master), or an object of amounts. @param {unknown} v @param {string} what */
function zoneOf(v, what) {
  if (isNum(v)) return { r: v, g: v, b: v, m: v };
  objectOf(v, what);
  const raw = /** @type {Record<string, any>} */ (v);
  /** @type {Record<string, number>} */
  const out = { r: 0, g: 0, b: 0, m: 0 };
  for (const k of ['r', 'g', 'b', 'm', 'start', 'width']) {
    if (raw[k] === undefined) continue;
    if (!isNum(raw[k])) throw new Error(`${what}.${k} is not a number`);
    out[k] = raw[k];
  }
  return out;
}

/**
 * One tree node, checked and with its defaults filled: `name` given or `look-<slug>-<i>`, the fields its type needs.
 * Unknown fields stay as they are. @param {Record<string, any>} raw @param {number} i @param {string} slug @param {string} kind
 */
function nodeOf(raw, i, slug, kind) {
  objectOf(raw, `tree[${i}]`);
  const type = raw.type;
  if (!NODE_TYPES.includes(type)) throw new Error(`unknown node type: ${type}`);
  if (kind === 'screen' && !SCREEN_TYPES.has(type)) throw new Error(`a screen look cannot hold a ${type} node`);
  const name = raw.name ?? `look-${slug}-${i}`;
  if (typeof name !== 'string' || !NODE_NAME.test(name)) throw new Error(`tree[${i}] name is not a file name: ${name}`);
  const node = /** @type {Record<string, any>} */ ({ ...raw, type, name });
  switch (type) {
    case 'matrix':
      node.matrix = nums(raw.matrix ?? IDENTITY_MATRIX, 9, `${name} matrix`);
      node.offset = raw.offset === undefined ? [0, 0, 0] : nums(raw.offset, 3, `${name} offset`);
      break;
    case 'cdl':
      node.slope = raw.slope === undefined ? [1, 1, 1] : nums(raw.slope, 3, `${name} slope`);
      node.offset = raw.offset === undefined ? [0, 0, 0] : nums(raw.offset, 3, `${name} offset`);
      node.power = raw.power === undefined ? [1, 1, 1] : nums(raw.power, 3, `${name} power`);
      if (raw.saturation !== undefined && !isNum(raw.saturation)) throw new Error(`${name} saturation is not a number`);
      node.saturation = raw.saturation ?? 1;
      break;
    case 'tone': {
      /* `contrast` is how a person says the midtones' amount in a look (SPEC-015 §5.1's example) */
      if (raw.contrast !== undefined && raw.midtones === undefined) node.midtones = raw.contrast;
      for (const zone of TONE_ZONES) {
        if (node[zone] === undefined) continue;
        node[zone] = zoneOf(node[zone], `${name} ${zone}`);
      }
      if (node.scontrast !== undefined && !isNum(node.scontrast)) throw new Error(`${name} scontrast is not a number`);
      break;
    }
    case 'rgbCurve': {
      /* per-channel curves: red, green, blue, and master (all three at once) */
      let any = false;
      for (const c of ['red', 'green', 'blue', 'master']) {
        if (raw[c] === undefined) continue;
        node[c] = curveOf(raw[c], `${name} ${c}`);
        any = true;
      }
      if (!any) throw new Error(`${name} has no curve`);
      break;
    }
    case 'hueCurve': {
      let any = false;
      for (const k of HUE_KEYS) {
        if (raw[k] === undefined) continue;
        node[k] = curveOf(raw[k], `${name} ${k}`);
        any = true;
      }
      if (!any) throw new Error(`${name} has no curve`);
      break;
    }
    case 'lut1d': {
      const size = raw.size;
      if (!Number.isInteger(size) || size < 2 || size > MAX_LUT1D) throw new Error(`${name} size is not a 1D table's: ${size}`);
      if (!Array.isArray(raw.values) || raw.values.length !== size * 3 || !raw.values.every(isNum)) {
        throw new Error(`${name} values must be ${size * 3} numbers`);
      }
      node.size = size;
      node.values = raw.values.map(Number);
      break;
    }
    case 'lut3d': {
      const size = raw.size;
      if (!Number.isInteger(size) || size < 2 || size > MAX_LUT3D) throw new Error(`${name} size is not a 3D table's: ${size}`);
      if (!Array.isArray(raw.values) || raw.values.length !== size ** 3 * 3 || !raw.values.every(isNum)) {
        throw new Error(`${name} values must be ${size ** 3 * 3} numbers`);
      }
      if (raw.interpolation !== undefined && raw.interpolation !== 'trilinear' && raw.interpolation !== 'tetrahedral') {
        throw new Error(`${name} interpolation is not trilinear or tetrahedral: ${raw.interpolation}`);
      }
      node.size = size;
      node.values = raw.values.map(Number);
      node.interpolation = raw.interpolation ?? 'trilinear';
      break;
    }
  }
  return node;
}

/**
 * A look manifest read and checked: its version, slug, kind, space and tree, each node's fields, and a residual path
 * that stays inside `residuals/` and belongs to this slug. Unknown fields are kept. @param {string | Record<string, any>} raw
 * @returns {Record<string, any>}
 */
export function readLook(raw) {
  let manifest = raw;
  if (typeof manifest === 'string') {
    try { manifest = JSON.parse(manifest); } catch { throw new Error('not a look manifest: not JSON'); }
  }
  objectOf(manifest, 'a look manifest');
  const look = /** @type {Record<string, any>} */ (manifest);
  if (look.version !== LOOK_VERSION) throw new Error(`look version must be ${LOOK_VERSION}`);
  if (typeof look.slug !== 'string' || !SLUG.test(look.slug)) throw new Error(`look slug is not a slug: ${look.slug}`);
  if (look.kind !== 'layer' && look.kind !== 'screen') throw new Error(`look kind must be layer or screen: ${look.kind}`);
  if (look.space !== 'acescct') throw new Error(`look space must be acescct: ${look.space}`);
  if (!Array.isArray(look.tree) || !look.tree.length) throw new Error('look tree must be a non-empty array');
  const tree = look.tree.map((/** @type {Record<string, any>} */ node, /** @type {number} */ i) => nodeOf(node, i, look.slug, look.kind));
  const seen = new Set();
  for (const node of tree) {
    if (seen.has(node.name)) throw new Error(`duplicate node name: ${node.name}`);
    seen.add(node.name);
  }
  if (look.residual !== undefined) {
    if (typeof look.residual !== 'string' || look.residual.includes('..') || !new RegExp(`^residuals/${look.slug}-[\\w.-]+\\.cube$`).test(look.residual)) {
      throw new Error(`residual must be residuals/${look.slug}-<name>.cube: ${look.residual}`);
    }
  }
  return { ...look, tree };
}

/** A strength as the tree takes it: a number in 0–1 (1 when it is not one). @param {unknown} t */
const strengthIn = (t) => (isNum(t) ? (t < 0 ? 0 : t > 1 ? 1 : t) : 1);

/** @param {number} v @param {number} id @param {number} t */
const toward = (v, id, t) => id + (v - id) * t;
/** `v × t`, a zero without a sign (a manifest's bytes must not differ by -0). @param {number} v @param {number} t */
const scaled = (v, t) => { const x = v * t; return x === 0 ? 0 : x; };

/**
 * `look` with its tree interpolated at strength `t`: CDL slopes and powers toward 1 and its offset toward 0, a tone
 * zone's amount toward 0, a curve's points toward the identity (its own: y = x for hue against hue and for the RGB
 * curves, y = 1 for the gain curves), a table's entries toward their input, a matrix toward the identity. 0 changes
 * nothing, 1 is the template as it is. @param {Record<string, any>} look @param {number} t
 */
export function strengthOf(look, t) {
  const s = strengthIn(t);
  return {
    ...look,
    tree: look.tree.map((/** @type {Record<string, any>} */ node) => {
      switch (node.type) {
        case 'matrix':
          return { ...node, matrix: node.matrix.map((/** @type {number} */ v, /** @type {number} */ i) => toward(v, IDENTITY_MATRIX[i], s)), offset: node.offset.map((/** @type {number} */ v) => scaled(v, s)) };
        case 'cdl':
          return {
            ...node,
            slope: node.slope.map((/** @type {number} */ v) => toward(v, 1, s)),
            offset: node.offset.map((/** @type {number} */ v) => scaled(v, s)),
            power: node.power.map((/** @type {number} */ v) => toward(v, 1, s)),
            saturation: toward(node.saturation, 1, s),
          };
        case 'tone': {
          /** @type {Record<string, any>} */
          const out = { ...node };
          for (const zone of TONE_ZONES) {
            const z = node[zone];
            if (!z) continue;
            out[zone] = { ...z, r: scaled(z.r, s), g: scaled(z.g, s), b: scaled(z.b, s), m: scaled(z.m, s) };
          }
          if (node.scontrast !== undefined) out.scontrast = scaled(node.scontrast, s);
          return out;
        }
        case 'rgbCurve': {
          /** @type {Record<string, any>} */
          const out = { ...node };
          for (const c of ['red', 'green', 'blue', 'master']) {
            const curve = node[c];
            if (!curve) continue;
            out[c] = {
              points: curve.points.map((/** @type {[number, number]} */ [x, y]) => [x, toward(y, x, s)]),
              ...(curve.slopes ? { slopes: curve.slopes.map((/** @type {number} */ v) => scaled(v, s)) } : {}),
            };
          }
          return out;
        }
        case 'hueCurve': {
          /** @type {Record<string, any>} */
          const out = { ...node };
          for (const k of HUE_KEYS) {
            const curve = node[k];
            if (!curve) continue;
            const gain = k !== 'hueHue';
            out[k] = {
              points: curve.points.map((/** @type {[number, number]} */ [x, y]) => [x, toward(y, gain ? 1 : x, s)]),
              ...(curve.slopes ? { slopes: curve.slopes.map((/** @type {number} */ v) => scaled(v, s)) } : {}),
            };
          }
          return out;
        }
        case 'lut1d':
          return { ...node, values: node.values.map((/** @type {number} */ v, /** @type {number} */ i) => toward(v, Math.floor(i / 3) / (node.size - 1), s)) };
        case 'lut3d':
          return {
            ...node,
            values: node.values.map((/** @type {number} */ v, /** @type {number} */ i) => {
              const g = Math.floor(i / 3), size = node.size;
              const r = Math.floor(g / (size * size)), green = Math.floor(g / size) % size, b = g % size;
              return toward(v, [r, green, b][i % 3] / (size - 1), s);
            }),
          };
        default:
          return node;
      }
    }),
  };
}

/** Whether a curve changes nothing. @param {Record<string, any>} curve @param {boolean} gain its identity y is 1, not x */
const straightCurve = (curve, gain) => curve.points.every((/** @type {[number, number]} */ [x, y]) => Math.abs(y - (gain ? 1 : x)) < 1e-12) && !curve.slopes?.some((/** @type {number} */ v) => Math.abs(v) > 1e-12);

/** Whether a node, interpolated, changes nothing (so the compiled file leaves it out). @param {Record<string, any>} node */
function identityNode(node) {
  const zero = (/** @type {number} */ v) => Math.abs(v) < 1e-12;
  switch (node.type) {
    case 'matrix':
      return node.matrix.every((/** @type {number} */ v, /** @type {number} */ i) => zero(v - IDENTITY_MATRIX[i])) && node.offset.every(zero);
    case 'cdl':
      return node.slope.every((/** @type {number} */ v) => zero(v - 1)) && node.offset.every(zero) && node.power.every((/** @type {number} */ v) => zero(v - 1)) && zero(node.saturation - 1);
    case 'tone':
      return TONE_ZONES.every((zone) => !node[zone] || ['r', 'g', 'b', 'm'].every((c) => zero(node[zone][c]))) && (node.scontrast === undefined || zero(node.scontrast));
    case 'rgbCurve':
      return ['red', 'green', 'blue', 'master'].every((c) => !node[c] || straightCurve(node[c], false));
    case 'hueCurve':
      return HUE_KEYS.every((k) => !node[k] || straightCurve(node[k], k !== 'hueHue'));
    case 'lut1d':
      return node.values.every((/** @type {number} */ v, /** @type {number} */ i) => zero(v - Math.floor(i / 3) / (node.size - 1)));
    case 'lut3d': {
      const size = node.size;
      return node.values.every((/** @type {number} */ v, /** @type {number} */ i) => {
        const g = Math.floor(i / 3);
        return zero(v - [Math.floor(g / (size * size)), Math.floor(g / size) % size, g % size][i % 3] / (size - 1));
      });
    }
    default:
      return false;
  }
}

/** A node as the CTF element its type calls for. @param {Record<string, any>} node */
function nodeXml(node) {
  switch (node.type) {
    case 'matrix': return matrixXml(node.name, { matrix: node.matrix, offset: node.offset });
    case 'cdl': return cdlXml(node.name, { slope: node.slope, offset: node.offset, power: node.power, saturation: node.saturation });
    case 'tone': {
      /** @type {Record<string, any>} */
      const t = {};
      for (const zone of TONE_ZONES) {
        const z = node[zone];
        if (!z) continue;
        t[zone] = {
          r: 1 + z.r, g: 1 + z.g, b: 1 + z.b, m: 1 + z.m,
          ...(z.start !== undefined ? { start: z.start } : {}),
          ...(z.width !== undefined ? { width: z.width } : {}),
        };
      }
      if (node.scontrast !== undefined) t.scontrast = 1 + node.scontrast;
      return toneXml(node.name, t);
    }
    case 'rgbCurve': return rgbCurveXml(node.name, node);
    case 'hueCurve': return hueCurveXml(node.name, node);
    case 'lut1d': return lut1dXml(node.name, { size: node.size, values: node.values });
    case 'lut3d': return lut3dXml(node.name, { size: node.size, values: node.values, interpolation: node.interpolation });
    default: throw new Error(`unknown node type: ${node.type}`);
  }
}

/**
 * A look compiled to CTF text at `strength`, its nodes that change nothing left out: `looks/look-<slug>-<pct>.ctf`
 * for a layer, `looks/filter-look-<slug>-<pct>.ctf` for the screen's variant. The same manifest and strength give the
 * same bytes. @param {Record<string, any>} look @param {{ strength?: number, screen?: boolean }} [how]
 */
export function lookCtf(look, { strength = look.strength?.default ?? 1, screen = look.kind === 'screen' } = {}) {
  const t = strengthIn(strength), pct = Math.round(t * 100);
  const id = `${screen ? 'filter-look' : 'look'}-${look.slug}`;
  const title = look.name?.en ?? look.slug;
  let text = newCtf(id, `${title}, ${pct}%`);
  for (const node of strengthOf(look, t).tree) {
    if (identityNode(node)) continue;
    text = setOp(text, node.name, nodeXml(node));
  }
  return text;
}

/** `compileLook`, as SPEC-015 §5.2 names it: `lookCtf` at a strength. @param {Record<string, any>} look @param {number} [strength] */
export const compileLook = (look, strength) => lookCtf(look, { strength });

/** The SHA-256 of a look's compiled file at `strength`: the golden a change to the compiler must keep. @param {Record<string, any>} look @param {{ strength?: number, screen?: boolean }} [how] */
export const lookHash = (look, how) => createHash('sha256').update(lookCtf(look, how)).digest('hex');

/** The file a look compiles to. @param {Record<string, any>} look @param {{ strength?: number, screen?: boolean }} [how] */
export const lookPath = (look, { strength = look.strength?.default ?? 1, screen = look.kind === 'screen' } = {}) =>
  `${LOOKS}/${screen ? 'filter-' : ''}look-${look.slug}-${Math.round(strengthIn(strength) * 100)}.ctf`;

/**
 * What a page or a still can draw of a look, as page-grade.mjs draws a grade: `exact` when every operation is drawn,
 * `skipped` the CTF operations left out (a hue curve, a 3D table, a film output). @param {Record<string, any>} look @param {{ strength?: number }} [how]
 */
export function screenOpsOf(look, { strength = look.strength?.default ?? 1 } = {}) {
  const stages = pageStages([{ name: lookPath(look, { strength }), text: lookCtf(look, { strength }) }]);
  if (!stages) return { exact: true, skipped: [] };
  const skipped = stages.skipped.map((s) => ELEMENT_OF[s.includes(': ') ? s.slice(s.indexOf(': ') + 2) : s] ?? s);
  return { exact: skipped.length === 0, skipped };
}
