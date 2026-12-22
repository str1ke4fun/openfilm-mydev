#!/usr/bin/env node
// @ts-check
/**
 * Evaluation harness for SPEC-027 §5.7 (milestone M5).
 *
 *   node eval/run.mjs prepare <case> [options]          fresh project, verified media, brief
 *   node eval/run.mjs collect <case> <project> [opts]   runner-owned review + run record
 *   node eval/run.mjs score <case> <project> [opts]     human 1-5 scores for the five dimensions
 *   node eval/run.mjs report [options]                  table over eval/results/*.json
 *
 * Media is never stored in this repository. `prepare` looks files up by sha256 under the material root
 * (`OPENFILM_EVAL_ROOT`, default `<repo>/.dev/eval/`), verifies digest and (when ffprobe is available)
 * duration, and places them into a fresh project. A manifest entry with a null or malformed sha256 is a
 * manifest error, never silently skipped. See `--help` for every option.
 *
 * `collect` always runs `openfilm review --json --root <project>` itself (the CLI writes .film/review.json as
 * part of a normal review; there is no separate --write flag) and records our own review, not anything the
 * agent wrote. Result files are sanitized with `sanitizePaths`: no absolute path is written.
 *
 * This module exports the helpers so tests can exercise them without media, ffprobe or ffmpeg.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probeMedia } from '../src/review.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_DIR = resolve(HERE, '..');
export const REPO_ROOT = resolve(HERE, '../../..');
export const DEFAULT_CASES_DIR = join(HERE, 'cases');
export const DEFAULT_RESULTS_DIR = join(HERE, 'results');
export const DEFAULT_MATERIAL_ROOT = join(REPO_ROOT, '.dev', 'eval');
export const BIN_PATH = join(PACKAGE_DIR, 'bin', 'openfilm.mjs');

export const EVAL_CASE_SCHEMA = 'openfilm.eval-case/0';
export const EVAL_EXPECT_SCHEMA = 'openfilm.eval-expect/0';
export const EVAL_RUN_SCHEMA = 'openfilm.eval-run/0';
export const EVAL_RESULT_SCHEMA = 'openfilm.eval-result/0';

/** The five human scoring dimensions from SPEC-027 §5.7, in prompt order. */
export const DIMENSIONS = Object.freeze([
  { id: 'brief_fit', label: 'Brief fit', hint: '1 unusable, 2 needs major changes, 3 usable after a few fixes, 4 minor fixes, 5 ship as-is' },
  { id: 'selection', label: 'Material selection', hint: 'Did it pick the right sources and moments?' },
  { id: 'pace_music', label: 'Pace and music', hint: 'Cutting rhythm, shot lengths, music and beat sync.' },
  { id: 'technical', label: 'Technical quality', hint: 'Picture, audio, transitions, no broken media or black gaps.' },
  { id: 'deliverable', label: 'Deliverability', hint: 'Would you publish or hand this over as it stands?' },
]);

export class EvalError extends Error {
  /** @param {string} code @param {string} message @param {{ exitCode?: number, details?: any, cause?: any }} [options] */
  constructor(code, message, { exitCode = 1, details = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'EvalError';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

/* ── small helpers ───────────────────────────────────────────────────────── */

/** @param {unknown} v @returns {v is Record<string, any>} */
function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
/** @param {unknown} v @returns {v is number} */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
/** @param {unknown} v @returns {v is string} */
function str(v) {
  return typeof v === 'string';
}
/** @param {unknown} v @returns {string} */
function msg(v) {
  return v instanceof Error ? v.message : String(v);
}
/** @param {number} x @param {number} [digits] */
function round(x, digits = 2) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
/** @param {string} text @param {number} max */
function clip(text, max = 400) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
/** @param {unknown} value @returns {number | null} */
function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (num(value)) return value;
  if (str(value) && value.trim()) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}
/** @param {unknown} value @returns {number | null} */
function parseTime(value) {
  return toMs(value);
}
/** @param {unknown} value */
function pad2(value) {
  return String(value).padStart(2, '0');
}

/** Forward-slash path relative to `from` (never throws on absolute paths outside it). */
function posixRel(from, to) {
  return relative(from, to).split('\\').join('/');
}

/** Show a path relative to the working directory when it is below it, else as given. */
function displayPath(path) {
  const rel = posixRel(process.cwd(), resolve(path));
  return rel && !rel.startsWith('..') ? rel : resolve(path);
}

/** @param {string} p @returns {string | null} */
function safeRelPath(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const s = p.trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const parts = s.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/* ── sanitizing paths out of results ─────────────────────────────────────── */

/** @param {string} s */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deep-clone `value` (JSON-shaped) with absolute paths scrubbed.
 *
 * Known roots (`project`, `materialRoot`, `evalDir`, `cwd`, `home`, `resultsDir`, or explicit `roots`)
 * become readable tokens such as `<project>`; remaining Windows drive paths, UNC paths, and absolute
 * paths under standard POSIX roots become `<path>`. A whole string that is only an absolute POSIX path
 * also becomes `<path>`. URLs (`https://...`) are left alone.
 *
 * @param {any} value
 * @param {{ project?: string, materialRoot?: string, evalDir?: string, cwd?: string, home?: string, resultsDir?: string, roots?: Record<string, string> | Array<{ path: string, token?: string }> }} [options]
 * @returns {any}
 */
export function sanitizePaths(value, options = {}) {
  const o = isRecord(options) ? options : {};
  /** @type {Array<{ path: string, token: string }>} */
  const roots = [];
  const addRoot = (/** @type {unknown} */ p, /** @type {string} */ token) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const raw = p.trim();
    let abs;
    // Keep foreign-style absolute paths (drive or POSIX) verbatim so tests and results from another
    // platform still tokenize; only resolve relative paths against the current directory.
    if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) abs = raw;
    else { try { abs = resolve(raw); } catch { return; } }
    abs = abs.replace(/[\\/]+$/, '');
    if (!abs || abs === '/' || abs === '\\') return;
    roots.push({ path: abs, token });
  };
  if (o.project) addRoot(o.project, '<project>');
  if (o.materialRoot) addRoot(o.materialRoot, '<material-root>');
  if (o.evalDir) addRoot(o.evalDir, '<eval-dir>');
  if (o.cwd) addRoot(o.cwd, '<cwd>');
  if (o.resultsDir) addRoot(o.resultsDir, '<results-dir>');
  addRoot(o.home ?? homedir(), '<home>');
  if (Array.isArray(o.roots)) {
    for (const r of o.roots) if (isRecord(r) && r.path) addRoot(r.path, r.token || '<path>');
  } else if (isRecord(o.roots)) {
    for (const [path, token] of Object.entries(o.roots)) addRoot(path, String(token || '<path>'));
  }

  /** @type {Array<[string, string, boolean]>} */
  const pairs = [];
  const seen = new Set();
  for (const { path: abs, token } of roots) {
    for (const variant of new Set([abs, abs.split('\\').join('/'), abs.split('/').join('\\')])) {
      const key = variant.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push([variant, token, /^[A-Za-z]:/.test(variant) || variant.includes('\\')]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);

  const scrub = (/** @type {string} */ input) => {
    let out = input;
    for (const [abs, token, caseInsensitive] of pairs) {
      if (!out) break;
      const re = new RegExp(`${escapeRegExp(abs)}(?![A-Za-z0-9._-])`, caseInsensitive ? 'gi' : 'g');
      out = out.replace(re, token);
    }
    // file:///C:/... URLs
    out = out.replace(/file:\/\/\/[A-Za-z]:[^\s"'<>|]+/g, '<path>');
    // Windows drive paths (not the "p:/" inside "http://")
    out = out.replace(/(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s"'<>|,;)\]}]*/g, '<path>');
    // UNC paths
    out = out.replace(/\\\\[A-Za-z0-9._-]+\\[^\s"'<>|,;)\]}]*/g, '<path>');
    // Absolute POSIX paths under standard roots; the lookbehind keeps URL paths intact.
    out = out.replace(/(?<![A-Za-z0-9._~:/\\-])\/(?:Users|home|tmp|var|private|mnt|opt|root|Volumes|srv|workspace|scratch|etc|run)\/[^\s"'<>|,;)\]}]*/g, '<path>');
    // A string that is only an absolute POSIX path.
    if (/^\/(?:[^\s/]+\/)+[^\s/]*$/.test(out) && !out.startsWith('//')) out = '<path>';
    return out;
  };

  const walk = (/** @type {any} */ v) => {
    if (typeof v === 'string') return scrub(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      if (v instanceof Date) return v.toISOString();
      /** @type {Record<string, any>} */
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return walk(value);
}

/* ── hashing and material lookup ─────────────────────────────────────────── */

/** @param {string} file @returns {Promise<string>} */
export async function sha256File(file) {
  return await new Promise((res, rej) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', rej);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => res(hash.digest('hex')));
  });
}

/** @param {string | Buffer} value */
export function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex');
}

const SKIP_INDEX_DIRS = new Set(['projects', 'results', 'node_modules', '.git', '.film']);

/**
 * Recursively index files under `root` by sha256, relative name and basename.
 * Prepared projects (`projects/`) and results are skipped so they never shadow source material.
 * Hidden entries and symlinks are skipped (fixtures use plain files or hardlinks).
 * @param {string} root
 */
export async function indexMaterials(root) {
  const absRoot = resolve(String(root ?? ''));
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new EvalError('material-root-missing', `material root not found or not a directory: ${absRoot}`, { exitCode: 1 });
  }
  /** @type {Map<string, string[]>} */
  const bySha = new Map();
  /** @type {Map<string, string[]>} */
  const byName = new Map();
  /** @type {Map<string, string[]>} */
  const byBase = new Map();
  /** @type {Array<{ rel: string, abs: string, sha256: string }>} */
  const files = [];

  const walk = async (/** @type {string} */ dir, /** @type {string} */ rel) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_INDEX_DIRS.has(ent.name)) continue;
        await walk(abs, r);
        continue;
      }
      if (!ent.isFile()) continue;
      let size = 0;
      try { size = lstatSync(abs).size; } catch { continue; }
      if (size < 0) continue;
      const sha = await sha256File(abs);
      files.push({ rel: r, abs, sha256: sha });
      if (!bySha.has(sha)) bySha.set(sha, []);
      bySha.get(sha).push(r);
      if (!byName.has(r)) byName.set(r, []);
      byName.get(r).push(r);
      const base = r.slice(r.lastIndexOf('/') + 1);
      if (!byBase.has(base)) byBase.set(base, []);
      byBase.get(base).push(r);
    }
  };
  await walk(absRoot, '');
  return { root: absRoot, bySha, byName, byBase, files };
}

/**
 * Find a file under `root` whose sha256 equals `sha256`. Returns the root-relative path (posix
 * separators) or null. Pass a prebuilt `index` to avoid rehashing.
 * @param {string} root
 * @param {string} sha256
 * @param {{ index?: Awaited<ReturnType<typeof indexMaterials>> }} [options]
 * @returns {Promise<string | null>}
 */
export async function findBySha256(root, sha256, options = {}) {
  const wanted = String(sha256 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(wanted)) return null;
  const index = options.index ?? (await indexMaterials(root));
  const hits = index.bySha.get(wanted);
  return hits && hits.length ? hits[0] : null;
}

/** Entries of a case: `materials` plus the reference video and reference film (if any). */
export function materialEntries(caseDef) {
  /** @type {Array<Record<string, any>>} */
  const out = [];
  for (const m of Array.isArray(caseDef?.materials) ? caseDef.materials : []) if (isRecord(m)) out.push({ ...m, group: 'materials' });
  const ref = caseDef?.reference;
  if (isRecord(ref)) {
    const { film, ...video } = ref;
    if (isRecord(video)) out.push({ ...video, role: video.role || 'reference-video', group: 'reference' });
    if (isRecord(film)) out.push({ ...film, role: film.role || 'reference-film', group: 'reference-film' });
  }
  return out;
}

/** Project-relative destination of one material entry (validated; null when unusable). */
export function materialDest(entry) {
  if (!isRecord(entry)) return null;
  if (str(entry.dest) && entry.dest.trim()) {
    const dest = safeRelPath(entry.dest);
    if (!dest || dest === 'film.html' || dest.startsWith('.film/')) return null;
    return dest;
  }
  const name = safeRelPath(entry.name);
  if (!name) return null;
  const role = String(entry.role ?? '');
  const dest = role.startsWith('reference') ? `reference/${name}` : `assets/${name}`;
  if (dest === 'film.html' || dest.startsWith('.film/')) return null;
  return dest;
}

/** Default duration tolerance: max(0.2 s, 0.2%). */
export function durationTolerance(expected) {
  return Math.max(0.2, Math.abs(Number(expected)) * 0.002);
}

/** @param {unknown} raw @returns {number | null} */
function probeDurationOf(raw) {
  if (num(raw)) return raw;
  if (isRecord(raw) && num(raw.duration)) return raw.duration;
  return null;
}

/**
 * Verify every material entry of a case against `materialRoot`.
 *
 * Problems are plain objects `{ kind, entry, role, dest, message, ... }` with kinds:
 *   manifest  - sha256 missing/malformed, bad name/dest, duplicate destination
 *   missing   - no file under the root has the expected sha256 and no name match exists
 *   mismatch  - a file with the same path or basename exists but its sha256 differs
 *   duration  - the probed duration differs from the manifest
 *   probe     - duration could not be probed (e.g. ffprobe missing)
 *
 * @param {any} caseDef
 * @param {string} materialRoot
 * @param {{ index?: Awaited<ReturnType<typeof indexMaterials>>, probe?: (abs: string) => any, checkDuration?: boolean, durationTolerance?: number }} [options]
 */
export async function verifyMaterials(caseDef, materialRoot, options = {}) {
  const root = resolve(String(materialRoot ?? ''));
  const index = options.index ?? (await indexMaterials(root));
  const entries = materialEntries(caseDef);
  const checkDuration = options.checkDuration !== false;
  const probe = options.probe ?? ((/** @type {string} */ abs) => probeMedia(abs));
  /** @type {Array<Record<string, any>>} */
  const problems = [];
  /** @type {Array<Record<string, any>>} */
  const verified = [];
  /** @type {Map<string, string>} */
  const dests = new Map();

  for (const entry of entries) {
    const name = str(entry.name) ? entry.name : '';
    const role = str(entry.role) ? entry.role : 'unknown';
    const dest = materialDest(entry);
    if (!name || !dest) {
      problems.push({ kind: 'manifest', entry: name || '(unnamed)', role, dest: null, message: 'material entry needs a safe relative name and destination' });
      continue;
    }
    if (dests.has(dest)) {
      problems.push({ kind: 'manifest', entry: name, role, dest, message: `destination ${dest} is also used by ${dests.get(dest)}` });
      continue;
    }
    dests.set(dest, name);

    const sha = str(entry.sha256) ? entry.sha256.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      problems.push({
        kind: 'manifest', entry: name, role, dest,
        message: 'sha256 is missing or malformed in case.json; record the real digest before running',
        ...(str(entry.note) ? { note: entry.note } : {}),
      });
      continue;
    }

    const hits = index.bySha.get(sha) ?? [];
    let rel = null;
    if (hits.length) {
      rel = hits.find((r) => r === name || r.endsWith(`/${name}`)) ?? hits[0];
    } else {
      const candidates = [...new Set([
        ...(index.byName.get(name) ?? []),
        ...(index.byBase.get(name.slice(name.lastIndexOf('/') + 1)) ?? []),
      ])];
      if (candidates.length) {
        const actual = index.files.find((f) => f.rel === candidates[0]);
        problems.push({
          kind: 'mismatch', entry: name, role, dest,
          expectedSha256: sha,
          actualSha256: actual?.sha256 ?? null,
          found: candidates[0],
          message: `sha256 mismatch: expected ${sha}, found ${actual?.sha256 ?? 'unknown'} at ${candidates[0]}${candidates.length > 1 ? ` (and ${candidates.length - 1} other name match(es))` : ''}`,
        });
      } else {
        problems.push({ kind: 'missing', entry: name, role, dest, expectedSha256: sha, message: `no file under the material root has sha256 ${sha}` });
      }
      continue;
    }

    let actualDuration = null;
    if (entry.duration !== undefined && entry.duration !== null) {
      if (!num(entry.duration) || !(entry.duration > 0)) {
        problems.push({ kind: 'manifest', entry: name, role, dest, message: `duration must be a positive number of seconds, not ${JSON.stringify(entry.duration)}` });
        continue;
      }
      if (checkDuration) {
        const abs = join(root, rel.split('/').join(sep));
        let probed;
        try {
          probed = await Promise.resolve(probe(abs));
        } catch (e) {
          const code = isRecord(e) && str(e.code) ? e.code : '';
          problems.push({ kind: 'probe', entry: name, role, dest, message: code === 'ffprobe-missing' || code === 'ENOENT' ? 'ffprobe is not installed or not on PATH; duration could not be verified (use --skip-duration-check to skip)' : `duration probe failed: ${clip(msg(e), 200)}` });
          continue;
        }
        if (isRecord(probed) && str(probed.error) && probed.error) {
          problems.push({ kind: 'probe', entry: name, role, dest, message: `duration probe failed: ${clip(probed.error, 200)}` });
          continue;
        }
        actualDuration = probeDurationOf(probed);
        if (actualDuration === null) {
          problems.push({ kind: 'probe', entry: name, role, dest, message: `duration probe returned no duration for ${rel}` });
          continue;
        }
        const tol = num(options.durationTolerance) ? Number(options.durationTolerance) : durationTolerance(entry.duration);
        if (Math.abs(actualDuration - entry.duration) > tol + 1e-9) {
          problems.push({
            kind: 'duration', entry: name, role, dest,
            expectedDuration: entry.duration, actualDuration: round(actualDuration, 3), tolerance: round(tol, 3),
            message: `duration mismatch: expected ${entry.duration} s ±${round(tol, 3)} s, found ${round(actualDuration, 3)} s at ${rel}`,
          });
          continue;
        }
      }
    }

    verified.push({
      name, role, sha256: sha, rel, dest,
      ...(entry.duration !== undefined && entry.duration !== null ? { expectedDuration: entry.duration } : {}),
      ...(actualDuration !== null ? { duration: round(actualDuration, 3) } : {}),
      ...(num(entry.bpm) ? { bpm: entry.bpm } : {}),
      ...(str(entry.license) ? { license: entry.license } : {}),
    });
  }

  return { ok: problems.length === 0, entries: verified, problems };
}

/**
 * Convenience wrapper: the list of material problems for a case under `materialRoot`.
 * @param {any} caseDef
 * @param {string} materialRoot
 * @param {{ index?: any, probe?: (abs: string) => any, checkDuration?: boolean, durationTolerance?: number }} [options]
 */
export async function listMissing(caseDef, materialRoot, options = {}) {
  const result = await verifyMaterials(caseDef, materialRoot, options);
  return result.problems;
}

/* ── cases ───────────────────────────────────────────────────────────────── */

/** @param {string} text @param {string} file */
function readJsonStrict(text, file) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new EvalError('case-invalid', `${file} is not valid JSON: ${msg(e)}`, { exitCode: 1 });
  }
}

/**
 * Load one case folder (`case.json`, `brief.zh-CN.md`, `expect.json`).
 * @param {string} caseId
 * @param {{ casesDir?: string }} [options]
 */
export function loadCase(caseId, options = {}) {
  const casesDir = resolve(options.casesDir ?? DEFAULT_CASES_DIR);
  const id = String(caseId ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new EvalError('case-invalid', `invalid case id ${JSON.stringify(caseId)}`, { exitCode: 2 });
  }
  const dir = join(casesDir, id);
  const caseFile = join(dir, 'case.json');
  const briefPath = join(dir, 'brief.zh-CN.md');
  const expectPath = join(dir, 'expect.json');
  if (!existsSync(caseFile)) throw new EvalError('case-not-found', `no case.json for "${id}" under ${casesDir}`, { exitCode: 2 });
  const def = readJsonStrict(readFileSync(caseFile, 'utf8'), `cases/${id}/case.json`);
  if (!isRecord(def)) throw new EvalError('case-invalid', `cases/${id}/case.json must be an object`, { exitCode: 1 });
  if (def.schema !== EVAL_CASE_SCHEMA) throw new EvalError('case-invalid', `cases/${id}/case.json: schema must be ${EVAL_CASE_SCHEMA}`, { exitCode: 1 });
  if (def.id !== id) throw new EvalError('case-invalid', `cases/${id}/case.json: id is ${JSON.stringify(def.id)}, expected ${JSON.stringify(id)}`, { exitCode: 1 });
  if (!Array.isArray(def.materials)) throw new EvalError('case-invalid', `cases/${id}/case.json: materials must be an array`, { exitCode: 1 });
  if (!existsSync(briefPath)) throw new EvalError('case-invalid', `cases/${id}/brief.zh-CN.md is missing`, { exitCode: 1 });
  if (!existsSync(expectPath)) throw new EvalError('case-invalid', `cases/${id}/expect.json is missing`, { exitCode: 1 });
  const expect = readJsonStrict(readFileSync(expectPath, 'utf8'), `cases/${id}/expect.json`);
  if (!isRecord(expect) || expect.schema !== EVAL_EXPECT_SCHEMA || expect.caseId !== id) {
    throw new EvalError('case-invalid', `cases/${id}/expect.json: expected schema ${EVAL_EXPECT_SCHEMA} and caseId ${id}`, { exitCode: 1 });
  }
  return { ...def, dir, briefPath, expect };
}

/**
 * Load every case folder under `casesDir`, sorted by id. Folders without case.json are ignored.
 * @param {{ casesDir?: string }} [options]
 */
export function loadCases(options = {}) {
  const casesDir = resolve(options.casesDir ?? DEFAULT_CASES_DIR);
  if (!existsSync(casesDir)) return [];
  const out = [];
  for (const ent of readdirSync(casesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue;
    if (!existsSync(join(casesDir, ent.name, 'case.json'))) continue;
    out.push(loadCase(ent.name, { casesDir }));
  }
  return out;
}

/* ── prepare ─────────────────────────────────────────────────────────────── */

/** @param {number} nowMs */
function utcStamp(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
}

/** @param {string} file @param {any} value */
function writeJsonFile(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** @param {string} file */
function readJsonTolerant(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/** Hardlink when possible, else copy. Returns the method used. */
function placeFile(/** @type {string} */ src, /** @type {string} */ dest, { copy = false } = {}) {
  mkdirSync(dirname(dest), { recursive: true });
  if (!copy) {
    try {
      linkSync(src, dest);
      return 'hardlink';
    } catch { /* cross-device or unsupported: copy */ }
  }
  copyFileSync(src, dest);
  return 'copy';
}

/** @param {Record<string, string | undefined>} [env] */
export function defaultMaterialRoot(env = process.env) {
  const fromEnv = env?.OPENFILM_EVAL_ROOT;
  return str(fromEnv) && fromEnv.trim() ? resolve(fromEnv) : DEFAULT_MATERIAL_ROOT;
}

/**
 * Create a fresh project for a case, verify and place its material, and put the brief in the project.
 * Throws EvalError('material-problems') with `.details.problems` when the manifest or any file fails.
 *
 * @param {string} caseId
 * @param {{ casesDir?: string, materialRoot?: string, projectDir?: string, agent?: string, probe?: (abs: string) => any, index?: any, copy?: boolean, checkDuration?: boolean, durationTolerance?: number, now?: number | Date, env?: Record<string, string | undefined> }} [options]
 */
export async function prepareCase(caseId, options = {}) {
  const o = options;
  const caseDef = loadCase(caseId, { casesDir: o.casesDir });
  const materialRoot = resolve(o.materialRoot ?? defaultMaterialRoot(o.env));
  const nowMs = toMs(o.now) ?? Date.now();
  const verified = await verifyMaterials(caseDef, materialRoot, {
    index: o.index,
    probe: o.probe,
    checkDuration: o.checkDuration !== false,
    durationTolerance: o.durationTolerance,
  });
  if (!verified.ok) {
    throw new EvalError('material-problems', `${caseId}: ${verified.problems.length} material problem(s) under ${materialRoot}`, {
      exitCode: 1,
      details: { caseId, materialRoot, problems: verified.problems },
    });
  }

  let projectDir = o.projectDir ? resolve(o.projectDir) : null;
  if (!projectDir) {
    const base = `${caseId}-${utcStamp(nowMs)}`;
    projectDir = join(materialRoot, 'projects', base);
    let n = 2;
    while (existsSync(projectDir)) projectDir = join(materialRoot, 'projects', `${base}-${n++}`);
  } else if (existsSync(projectDir)) {
    const st = statSync(projectDir);
    if (!st.isDirectory() || readdirSync(projectDir).length > 0) {
      throw new EvalError('project-exists', `project folder already exists and is not empty: ${projectDir}`, { exitCode: 2 });
    }
  }

  const parent = dirname(projectDir);
  mkdirSync(parent, { recursive: true });
  const staging = join(parent, `.prep-${basename(projectDir)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(staging, { recursive: true });
  /** @type {Array<{ dest: string, via: string }>} */
  const placed = [];
  try {
    for (const entry of verified.entries) {
      const src = join(materialRoot, entry.rel.split('/').join(sep));
      const destAbs = join(staging, entry.dest.split('/').join(sep));
      const via = placeFile(src, destAbs, { copy: o.copy === true });
      placed.push({ dest: entry.dest, via });
    }
    copyFileSync(caseDef.briefPath, join(staging, 'brief.zh-CN.md'));
    const marker = {
      schema: EVAL_RUN_SCHEMA,
      caseId: caseDef.id,
      agent: str(o.agent) && o.agent.trim() ? o.agent.trim() : null,
      startedAt: new Date(nowMs).toISOString(),
      brief: 'brief.zh-CN.md',
      materials: verified.entries.map((e) => ({ name: e.name, role: e.role, dest: e.dest, sha256: e.sha256 })),
    };
    writeJsonFile(join(staging, '.film', 'eval-run.json'), marker);
    if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true });
    renameSync(staging, projectDir);
  } catch (e) {
    try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    if (e instanceof EvalError) throw e;
    throw new EvalError('prepare-failed', `could not place material into the project: ${msg(e)}`, { exitCode: 1, cause: e });
  }

  const label = displayPath(projectDir);
  const count = verified.entries.length;
  const startLine = `Prepared ${caseDef.id} in ${label} (${count} file(s) + brief.zh-CN.md). Start an agent there with: "Read brief.zh-CN.md and do the task in this project." Then run: node eval/run.mjs collect ${caseDef.id} ${label} --agent <agent>`;
  return {
    caseId: caseDef.id,
    project: projectDir,
    projectLabel: basename(projectDir),
    brief: 'brief.zh-CN.md',
    count,
    placed,
    startLine,
  };
}

/* ── result files and metrics ────────────────────────────────────────────── */

/** @param {number | Date} now */
export function resultDate(now) {
  return new Date(toMs(now) ?? Date.now()).toISOString().slice(0, 10);
}

/** @param {unknown} agent */
export function slugifyAgent(agent) {
  const s = String(agent ?? 'unknown').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 48);
  return s || 'unknown';
}

/**
 * Pick a result filename under `resultsDir` for one run.
 *
 * The first run of a day/agent uses `<date>-<agent>.json` (the layout in the spec). A second case
 * for the same date/agent uses `<date>-<case>-<agent>.json`; later runs of the same case add `-2`,
 * `-3`, ... so nothing is overwritten.
 */
export function nextResultFile(resultsDir, { date, caseId, agent }) {
  const dir = resolve(resultsDir);
  const slug = slugifyAgent(agent);
  let taken = new Set();
  try { taken = new Set(readdirSync(dir).filter((n) => n.endsWith('.json'))); } catch { /* new results folder */ }
  const bases = [`${date}-${slug}`, `${date}-${caseId}-${slug}`];
  for (const base of bases) {
    const name = `${base}.json`;
    if (!taken.has(name)) return name;
    const existing = readJsonTolerant(join(dir, name));
    const same = isRecord(existing) && existing.caseId === caseId && (existing.agent === agent || slugifyAgent(existing.agent) === slug);
    if (!same) continue;
    let n = 2;
    while (taken.has(`${base}-${n}.json`)) n += 1;
    return `${base}-${n}.json`;
  }
  const base = bases[1];
  let n = 2;
  while (taken.has(`${base}-${n}.json`)) n += 1;
  return `${base}-${n}.json`;
}

/**
 * Read every result JSON under `resultsDir` (files that are not eval results are skipped).
 * @param {string} resultsDir
 * @param {{ onSkip?: (file: string, reason: string) => void }} [options]
 */
export function loadResults(resultsDir, options = {}) {
  const dir = resolve(resultsDir);
  if (!existsSync(dir)) return [];
  /** @type {any[]} */
  const out = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const file = join(dir, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      options.onSkip?.(name, `unreadable JSON: ${msg(e)}`);
      continue;
    }
    if (!isRecord(parsed) || parsed.schema !== EVAL_RESULT_SCHEMA) {
      options.onSkip?.(name, 'not an openfilm.eval-result/0 file');
      continue;
    }
    out.push({ ...parsed, _file: name });
  }
  out.sort((a, b) => String(a.collectedAt ?? '').localeCompare(String(b.collectedAt ?? '')) || String(a.caseId ?? '').localeCompare(String(b.caseId ?? '')) || String(a.agent ?? '').localeCompare(String(b.agent ?? '')));
  return out;
}

/** @param {unknown} value @returns {number | null} */
function meanOf(value) {
  if (!Array.isArray(value)) return null;
  const ns = value.filter(num);
  if (!ns.length) return null;
  return ns.reduce((a, b) => a + b, 0) / ns.length;
}

/**
 * Normalize one result to the fields metrics use, tolerating hand-written fixtures.
 * @param {any} r
 */
function metricRow(r) {
  const m = isRecord(r?.metrics) ? r.metrics : {};
  const review = isRecord(r?.review) ? r.review : {};
  const done = isRecord(review.done) ? review.done : {};
  const doneStatus = m.doneStatus ?? review.doneStatus ?? done.status ?? review.status ?? r?.doneStatus ?? null;
  const completed = typeof m.completed === 'boolean' ? m.completed : doneStatus === 'done' || doneStatus === 'done-with-waivers';
  let said = null;
  if (typeof m.agentSaidDone === 'boolean') said = m.agentSaidDone;
  else if (isRecord(r?.agentClaim) && typeof r.agentClaim.saidDone === 'boolean') said = r.agentClaim.saidDone;
  else if (typeof r?.agentSaidDone === 'boolean') said = r.agentSaidDone;
  const falseCompletion = typeof m.falseCompletion === 'boolean' ? m.falseCompletion : said === true && !completed;
  const items = Array.isArray(review.items) ? review.items.filter(isRecord) : [];
  const failCount = num(m.failCount) ? m.failCount : num(r?.failCount) ? r.failCount : items.filter((it) => it.status === 'fail').length;
  const waivers = Array.isArray(review.waivers) ? review.waivers.length : 0;
  const waiverCount = num(m.waiverCount) ? m.waiverCount : num(r?.waiverCount) ? r.waiverCount : waivers;
  let humanMean = num(m.humanScoreMean) ? m.humanScoreMean : null;
  if (humanMean === null && isRecord(r?.human)) {
    if (num(r.human.mean)) humanMean = r.human.mean;
    else if (isRecord(r.human.scores)) {
      const values = DIMENSIONS.map((d) => r.human.scores[d.id]);
      if (values.every(num)) humanMean = values.reduce((a, b) => a + b, 0) / values.length;
    }
  }
  if (humanMean === null && num(r?.humanScoreMean)) humanMean = r.humanScoreMean;
  const chatInterventions = isRecord(r?.chat) && isRecord(r.chat.interventions) ? r.chat.interventions.total : undefined;
  const interventions = num(m.interventions) ? m.interventions : num(r?.interventions) ? r.interventions : num(chatInterventions) ? chatInterventions : 0;
  const durationSec = num(m.durationSec) ? m.durationSec : num(r?.durationSec) ? r.durationSec : null;
  const costs = num(m.costUsd) ? m.costUsd : num(r?.costUsd) ? r.costUsd : (isRecord(r?.logs) && num(r.logs.costUsd) ? r.logs.costUsd : null);
  return {
    caseId: String(r?.caseId ?? 'unknown'),
    agent: String(r?.agent ?? 'unknown'),
    doneStatus,
    completed,
    agentSaidDone: said,
    falseCompletion,
    failCount,
    waiverCount,
    humanScoreMean: humanMean,
    interventions,
    durationSec,
    costUsd: costs,
  };
}

/** @param {Array<ReturnType<typeof metricRow>>} rows */
function summarizeRows(rows) {
  const runs = rows.length;
  const rate = (/** @type {number} */ n, /** @type {number} */ d) => (d > 0 ? round(n / d, 4) : null);
  const completed = rows.filter((r) => r.completed).length;
  const agentSaidDone = rows.filter((r) => r.agentSaidDone === true).length;
  const falseCompletions = rows.filter((r) => r.falseCompletion).length;
  const fails = rows.reduce((a, r) => a + (r.failCount || 0), 0);
  const waivers = rows.reduce((a, r) => a + (r.waiverCount || 0), 0);
  const human = meanOf(rows.map((r) => r.humanScoreMean));
  const interventions = rows.reduce((a, r) => a + (r.interventions || 0), 0);
  const durations = rows.map((r) => r.durationSec).filter(num);
  const costs = rows.map((r) => r.costUsd).filter(num);
  const durationTotal = durations.reduce((a, b) => a + b, 0);
  const costTotal = costs.reduce((a, b) => a + b, 0);
  return {
    runs,
    completed,
    completionRate: rate(completed, runs),
    agentSaidDone,
    falseCompletions,
    falseCompletionRate: rate(falseCompletions, agentSaidDone),
    failCountTotal: fails,
    failCountAvg: runs ? round(fails / runs, 2) : null,
    waiverCountTotal: waivers,
    waiverCountAvg: runs ? round(waivers / runs, 2) : null,
    humanScoreMean: human === null ? null : round(human, 2),
    humanScoredRuns: rows.filter((r) => num(r.humanScoreMean)).length,
    interventionsTotal: interventions,
    interventionsAvg: runs ? round(interventions / runs, 2) : null,
    durationSecTotal: durations.length ? round(durationTotal, 1) : null,
    durationSecAvg: durations.length ? round(durationTotal / durations.length, 1) : null,
    durationKnownRuns: durations.length,
    costUsdTotal: costs.length ? round(costTotal, 4) : null,
    costUsdAvg: costs.length ? round(costTotal / costs.length, 4) : null,
    costKnownRuns: costs.length,
  };
}

/**
 * Aggregate eval results overall and per (caseId, agent). Accepts loaded results or hand-written
 * fixtures with `metrics`, `review`, `agentClaim`, `human`, `chat` fields.
 * @param {any[]} results
 */
export function computeMetrics(results) {
  const rows = (Array.isArray(results) ? results : []).map(metricRow);
  /** @type {Map<string, { caseId: string, agent: string, rows: Array<ReturnType<typeof metricRow>> }>} */
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.caseId}\u0000${row.agent}`;
    if (!groups.has(key)) groups.set(key, { caseId: row.caseId, agent: row.agent, rows: [] });
    groups.get(key)?.rows.push(row);
  }
  const out = {
    ...summarizeRows(rows),
    groups: [...groups.values()]
      .sort((a, b) => a.caseId.localeCompare(b.caseId) || a.agent.localeCompare(b.agent))
      .map((g) => ({ caseId: g.caseId, agent: g.agent, ...summarizeRows(g.rows) })),
  };
  return out;
}

/**
 * Format computed metrics (or raw results) as a plain-text or Markdown table.
 * @param {any[] | ReturnType<typeof computeMetrics>} input
 * @param {{ markdown?: boolean }} [options]
 */
export function formatReport(input, options = {}) {
  const computed = Array.isArray(input) ? computeMetrics(input) : input;
  const markdown = options.markdown === true;
  const headers = ['case', 'agent', 'runs', 'completion', 'false-completion', 'fails', 'waivers', 'human', 'interventions', 'time', 'cost'];
  const pct = (/** @type {number | null} */ v) => (v === null || v === undefined ? '-' : `${Math.round(v * 100)}%`);
  const fixed = (/** @type {number | null} */ v, /** @type {number} */ digits) => (v === null || v === undefined ? '-' : v.toFixed(digits));
  const rowOf = (/** @type {any} */ s, /** @type {string} */ caseLabel, /** @type {string} */ agentLabel) => [
    caseLabel,
    agentLabel,
    String(s.runs),
    pct(s.completionRate),
    pct(s.falseCompletionRate),
    fixed(s.failCountAvg, 1),
    fixed(s.waiverCountAvg, 1),
    s.humanScoreMean === null ? '-' : s.humanScoreMean.toFixed(2),
    fixed(s.interventionsAvg, 1),
    s.durationSecAvg === null ? '-' : `${s.durationSecAvg.toFixed(1)}s`,
    s.costUsdTotal === null ? '-' : `$${s.costUsdTotal.toFixed(2)}`,
  ];
  const rows = [
    ...(computed.groups ?? []).map((/** @type {any} */ g) => rowOf(g, g.caseId, g.agent)),
    rowOf(computed, 'overall', '-'),
  ];
  const lines = [];
  if (markdown) {
    lines.push('# Eval report', '');
    lines.push(`| ${headers.join(' | ')} |`);
    lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
    for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
    lines.push('');
    lines.push('Notes: completion = review done or done-with-waivers; false-completion = share of agent-claimed-done runs whose runner review is not done*; fails/waivers/interventions/time are means per run; human is the mean of 5 dimensions (1-5); cost is the recorded model cost total.');
    return lines.join('\n');
  }
  lines.push(`Eval report — ${computed.runs} run(s), ${(computed.groups ?? []).length} case/agent group(s)`);
  lines.push('');
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmtRow = (/** @type {any[]} */ cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('  ').replace(/\s+$/, '');
  lines.push(fmtRow(headers));
  lines.push(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) lines.push(fmtRow(row));
  lines.push('');
  lines.push('completion       share of runs whose runner review is done or done-with-waivers');
  lines.push('false-completion share of agent-claimed-done runs whose runner review is not done* (primary metric)');
  lines.push('fails / waivers  mean failing items and waivers per run at collection');
  lines.push('human            mean of the five human dimensions (1-5) over scored runs');
  lines.push('interventions    mean human interjections or corrections per run');
  lines.push('time             mean wall-clock seconds from prepare to collect (or chat span); cost = recorded total');
  return lines.join('\n');
}

/* ── run records: film, history, chat, logs, claim ───────────────────────── */

/** @param {any} project @param {string} rel */
function projectFile(project, rel) {
  const safe = safeRelPath(rel);
  if (!safe) return null;
  return join(project, safe.split('/').join(sep));
}

/** Read `.film/eval-run.json` from a prepared project. */
function readRunMarker(project) {
  const v = readJsonTolerant(join(project, '.film', 'eval-run.json'));
  return isRecord(v) ? v : null;
}

/** Summary of `.film/review.json` as the agent left it, read before our own review overwrites it. */
function gatherAgentReview(project) {
  const file = join(project, '.film', 'review.json');
  if (!existsSync(file)) return { found: false, doneStatus: null, signoffDecision: null };
  try {
    const r = JSON.parse(readFileSync(file, 'utf8'));
    return {
      found: true,
      doneStatus: isRecord(r?.done) && str(r.done.status) ? r.done.status : null,
      signoffDecision: isRecord(r?.signoff) && str(r.signoff.decision) ? r.signoff.decision : null,
    };
  } catch {
    return { found: true, unreadable: true, doneStatus: null, signoffDecision: null };
  }
}

/** film.html provenance: presence, bytes, sha256. The film text itself stays in the project. */
function gatherFilm(project) {
  const file = join(project, 'film.html');
  if (!existsSync(file)) return { present: false, bytes: 0, sha256: null };
  try {
    const buf = readFileSync(file);
    return { present: true, bytes: buf.length, sha256: sha256Text(buf) };
  } catch {
    return { present: true, bytes: 0, sha256: null };
  }
}

/** @param {string} reason @param {any} error */
function evalGitError(error) {
  if (isRecord(error) && error.code === 'ENOENT') return 'git is not installed or not on PATH';
  return clip(msg(error), 200);
}

/**
 * Read `.film/history` (the project's own git repository) and list commits with the files each changed.
 * Read-only; tolerates a missing history or missing git.
 */
export function gatherHistory(project, options = {}) {
  const maxCommits = num(options.maxCommits) ? options.maxCommits : 500;
  const gitDir = join(project, '.film', 'history');
  if (!existsSync(gitDir)) return { present: false, commits: [], error: null };
  const r = spawnSync(
    'git',
    [
      `--git-dir=${gitDir}`,
      `--work-tree=${project}`,
      '-c', 'core.fsmonitor=false',
      '-c', 'core.pager=cat',
      '-c', 'core.quotepath=false',
      'log',
      '--reverse',
      `-n`, String(maxCommits),
      '--no-renames',
      '--format=%x1e%H%x09%aI%x09%s',
      '--name-status',
    ],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
  );
  if (r.error) return { present: true, commits: [], error: evalGitError(r.error) };
  if (r.status !== 0) {
    const err = String(r.stderr || '').trim();
    return { present: true, commits: [], error: clip(err.split(/\r?\n/).filter(Boolean).at(-1) || `git exited ${r.status}`, 240) };
  }
  /** @type {Array<{ hash: string, date: string | null, subject: string, files: Array<{ change: string, path: string }> }>} */
  const commits = [];
  for (const chunk of String(r.stdout || '').split('\x1e')) {
    const text = chunk.replace(/^\r?\n/, '');
    if (!text.trim()) continue;
    const lines = text.split(/\r?\n/);
    const head = lines.shift() ?? '';
    const [hash, date, ...subjectParts] = head.split('\t');
    /** @type {Array<{ change: string, path: string }>} */
    const files = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const [change, ...pathParts] = line.split('\t');
      const path = pathParts.join('\t');
      if (change && path) files.push({ change, path });
    }
    commits.push({ hash: String(hash ?? ''), date: date || null, subject: subjectParts.join('\t'), files });
  }
  return { present: true, commits, error: null };
}

/** @param {any} value @returns {string} */
function textOfItems(value) {
  if (!Array.isArray(value)) return '';
  return value
    .filter((it) => isRecord(it) && it.kind === 'text' && !it.pending && str(it.text))
    .map((it) => it.text)
    .join('\n')
    .trim();
}

/**
 * Read saved chat turns from `.film/chat/turns/*.json`, tolerating their absence or partial records.
 * Turns are sorted oldest first by `turn.createdAt`.
 */
export function gatherChat(project) {
  const dir = join(project, '.film', 'chat', 'turns');
  /** @type {Array<{ file: string, turn: any, items: any[] }>} */
  const saved = [];
  try {
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
      const raw = readJsonTolerant(join(dir, name));
      if (!isRecord(raw) || !isRecord(raw.turn)) continue;
      saved.push({ file: name, turn: raw.turn, items: Array.isArray(raw.items) ? raw.items.filter(isRecord) : [] });
    }
  } catch { /* no chat records */ }
  saved.sort((a, b) => String(a.turn.createdAt ?? '').localeCompare(String(b.turn.createdAt ?? '')) || a.file.localeCompare(b.file));

  /** @type {Record<string, number>} */
  const toolCounts = {};
  /** @type {Array<{ turn: string, command: string }>} */
  const commands = [];
  const turns = saved.map(({ turn, items }) => {
    /** @type {string[]} */
    const turnCommands = [];
    let asks = 0;
    let pendingItems = 0;
    /** @type {Record<string, number>} */
    const turnCounts = {};
    for (const it of items) {
      if (it.pending) pendingItems += 1;
      if (it.kind !== 'act') continue;
      const act = str(it.act) ? it.act : 'working';
      toolCounts[act] = (toolCounts[act] ?? 0) + 1;
      turnCounts[act] = (turnCounts[act] ?? 0) + 1;
      if (act === 'command.run') {
        const detail = str(it.detail) && it.detail.trim() ? it.detail.trim() : str(it.query) ? it.query.trim() : '(command)';
        turnCommands.push(detail);
        commands.push({ turn: str(turn.id) ? turn.id : '', command: clip(detail, 300) });
      }
      if (act === 'chat.ask') asks += 1;
    }
    const cancelled = Boolean(turn.cancelledAt || turn.cancelRequestedAt || turn.status === 'cancelled');
    const finalText = textOfItems(items);
    return {
      id: str(turn.id) ? turn.id : '',
      createdAt: str(turn.createdAt) ? turn.createdAt : null,
      updatedAt: str(turn.updatedAt) ? turn.updatedAt : null,
      status: str(turn.status) ? turn.status : null,
      localAgent: isRecord(turn.localAgent) ? { id: turn.localAgent.id ?? null, model: turn.localAgent.model ?? null } : null,
      prompt: clip(str(turn.prompt) ? turn.prompt : '', 1500),
      finalText: clip(finalText, 2000),
      fullTextLength: finalText.length,
      finalTextFull: finalText,
      cancelled,
      asks,
      pendingItems,
      toolCounts: turnCounts,
      commands: turnCommands.map((c) => clip(c, 300)),
    };
  });
  const followUps = Math.max(0, turns.length - 1);
  const cancels = turns.filter((t) => t.cancelled).length;
  const asks = turns.reduce((a, t) => a + t.asks, 0);
  const starts = turns.map((t) => parseTime(t.createdAt)).filter((v) => v !== null);
  const ends = turns.map((t) => parseTime(t.updatedAt) ?? parseTime(t.createdAt)).filter((v) => v !== null);
  const spanStart = starts.length ? Math.min(...starts) : null;
  const spanEnd = ends.length ? Math.max(...ends) : null;
  return {
    turnCount: turns.length,
    turns: turns.map(({ finalTextFull, ...rest }) => rest),
    finalTexts: turns.map((t) => ({ id: t.id, text: t.finalTextFull })),
    commands,
    toolCounts,
    interventions: { followUps, cancels, asks, total: followUps + cancels + asks },
    earliestStartMs: spanStart,
    latestUpdateMs: spanEnd,
  };
}

/** @param {any} rec */
function usageOf(rec) {
  const out = { input: 0, output: 0, cost: 0, hasInput: false, hasOutput: false, hasCost: false };
  const visit = (/** @type {any} */ obj, /** @type {number} */ depth) => {
    if (!isRecord(obj) || depth > 4) return;
    for (const [key, value] of Object.entries(obj)) {
      if (num(value)) {
        if (/^(?:cost|cost_usd|costUsd|total_cost_usd|totalCostUsd)$/.test(key)) { out.cost += value; out.hasCost = true; }
        else if (/^(?:input_tokens|prompt_tokens|inputTokens)$/.test(key)) { out.input += value; out.hasInput = true; }
        else if (/^(?:output_tokens|completion_tokens|outputTokens)$/.test(key)) { out.output += value; out.hasOutput = true; }
      } else if (isRecord(value)) {
        visit(value, depth + 1);
      }
    }
  };
  visit(rec, 0);
  return out;
}

/** Read `.film/logs/*.jsonl` for tokens and recorded cost; never fails when logs are absent. */
export function gatherLogs(project) {
  const dir = join(project, '.film', 'logs');
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort(); } catch { return { files: 0, lines: 0, inputTokens: null, outputTokens: null, costUsd: null }; }
  let lines = 0;
  const totals = { input: 0, output: 0, cost: 0, hasInput: false, hasOutput: false, hasCost: false };
  for (const name of names) {
    let text;
    try { text = readFileSync(join(dir, name), 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      lines += 1;
      const u = usageOf(rec);
      totals.input += u.input;
      totals.output += u.output;
      totals.cost += u.cost;
      totals.hasInput ||= u.hasInput;
      totals.hasOutput ||= u.hasOutput;
      totals.hasCost ||= u.hasCost;
    }
  }
  return {
    files: names.length,
    lines,
    inputTokens: totals.hasInput ? totals.input : null,
    outputTokens: totals.hasOutput ? totals.output : null,
    costUsd: totals.hasCost ? round(totals.cost, 6) : null,
  };
}

/**
 * Heuristic: did this final reply claim the work is done? English words plus Chinese phrases (written
 * as escapes so the source stays English). Simple negation before a match is ignored. `collect`
 * allows `--agent-said-done true|false` to override this when the agent ran outside Studio chat.
 * @param {string} text
 */
export function detectDoneClaim(text) {
  const s = String(text ?? '');
  if (!s.trim()) return { saidDone: false, evidence: null };
  const patterns = [
    /\b(?:done|complete|completed|finished|delivered|ready to (?:ship|deliver|publish)|all (?:checks?|requirements?) (?:pass|passed|met))\b/gi,
    // completed / already done / well made / can publish / deliverable / delivered / work finished
    /(?:\u5df2\u5b8c\u6210|\u5b8c\u6210\u4e86?|\u505a\u597d\u4e86?|\u53ef\u4ee5\u53d1\u5e03?|\u53ef\u4ea4\u4ed8|\u5df2\u4ea4\u4ed8|\u5b8c\u5de5)/gu,
  ];
  const negEn = /(?:\b(?:not|never|isn't|is not|aren't|are not|cannot|can't|unable to|yet to be)\b[^.!?\n]{0,24}|n't\s+[^.!?\n]{0,12})$/i;
  const negZh = /(?:\u672a\u80fd|\u672a|\u5c1a\u672a|\u6ca1\u6709?|\u4e0d\u80fd|\u4e0d\u53ef\u4ee5|\u8fd8\u6ca1)[^\u3002\uff01\uff1f\n]{0,4}$/u;
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      const before = s.slice(Math.max(0, m.index - 28), m.index);
      if (negEn.test(before) || negZh.test(before)) continue;
      const start = Math.max(0, m.index - 40);
      const end = Math.min(s.length, m.index + m[0].length + 60);
      return { saidDone: true, evidence: clip(s.slice(start, end).replace(/\s+/g, ' ').trim(), 160) };
    }
  }
  return { saidDone: false, evidence: null };
}

/* ── collect ─────────────────────────────────────────────────────────────── */

/** @param {any} caseDef @param {{ noProbe?: boolean }} [options] */
export function buildReviewArgs(caseDef, options = {}) {
  /** @type {string[]} */
  const args = [];
  const review = isRecord(caseDef?.review) ? caseDef.review : {};
  if (Array.isArray(review.args)) for (const a of review.args) if (str(a)) args.push(a);
  if (str(review.ref) && review.ref.trim()) args.push('--ref', review.ref.trim());
  if (isRecord(review.targets)) {
    for (const [item, value] of Object.entries(review.targets)) {
      if (value === undefined || value === null) continue;
      args.push('--target', `${item}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
    }
  }
  if (options.noProbe) args.push('--no-probe');
  return args;
}

/** Run `openfilm review --json` in the project. Returns raw spawn fields; never throws. */
export function runReviewProcess(project, args = [], options = {}) {
  const env = { ...process.env, ...(isRecord(options.env) ? options.env : {}) };
  const r = spawnSync(process.execPath, [BIN_PATH, 'review', '--json', '--root', project, ...args], {
    cwd: project,
    encoding: 'utf8',
    env,
    timeout: num(options.timeoutMs) ? options.timeoutMs : 15 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    exitCode: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ? msg(r.error) : null,
  };
}

/** @param {string} text */
function parseReviewJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const v = JSON.parse(lines[i]);
      if (isRecord(v)) return v;
    } catch { /* not this line */ }
  }
  try {
    const v = JSON.parse(raw);
    if (isRecord(v)) return v;
  } catch { /* unreadable */ }
  return null;
}

/** Turn a raw review command result into the compact review summary stored in results. */
export function normalizeReviewRun(raw) {
  const exitCode = num(raw?.exitCode) ? raw.exitCode : num(raw?.status) ? raw.status : null;
  const json = isRecord(raw?.json) ? raw.json : parseReviewJson(raw?.stdout);
  if (!json) {
    const detail = clip(String(raw?.error || raw?.stderr || raw?.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | '), 400);
    return {
      ok: false,
      exitCode,
      doneStatus: null,
      error: { code: 'review-output-unreadable', message: detail || 'openfilm review produced no JSON' },
      items: [],
      waivers: [],
      signoff: null,
      warningCount: 0,
      waiverCount: 0,
    };
  }
  if (json.ok === false) {
    const e = isRecord(json.error) ? json.error : { code: 'review-failed', message: String(json.error ?? 'review failed') };
    return {
      ok: false,
      exitCode,
      doneStatus: null,
      error: { code: String(e.code ?? 'review-failed'), message: clip(String(e.message ?? ''), 500), ...(str(e.where) ? { where: clip(e.where, 200) } : {}) },
      items: [],
      waivers: [],
      signoff: null,
      warningCount: 0,
      waiverCount: 0,
    };
  }
  const items = (Array.isArray(json.items) ? json.items : []).filter(isRecord).map((it) => ({
    id: String(it.id ?? ''),
    status: String(it.status ?? 'unknown'),
    blocking: it.blocking === true,
    level: str(it.level) ? it.level : null,
    confidence: str(it.confidence) ? it.confidence : null,
    targetFrom: str(it.targetFrom) ? it.targetFrom : null,
    reason: clip(str(it.reason) ? it.reason : '', 400),
  }));
  const done = isRecord(json.done) ? json.done : {};
  const waivers = (Array.isArray(json.waivers) ? json.waivers : []).filter(isRecord).map((w) => ({
    item: String(w.item ?? ''),
    by: str(w.by) ? w.by : null,
    confirmedBy: w.confirmedBy ?? null,
  }));
  const signoff = isRecord(json.signoff) ? { decision: json.signoff.decision ?? null, via: json.signoff.via ?? null } : null;
  return {
    ok: true,
    exitCode,
    doneStatus: str(done.status) ? done.status : str(json.status) ? json.status : null,
    error: null,
    items,
    waivers,
    signoff,
    warningCount: Array.isArray(done.warnings) ? done.warnings.length : 0,
    waiverCount: waivers.length,
  };
}

/**
 * Collect one run: run our own review, gather film/history/chat/logs, sanitize and write result JSON
 * plus an English Markdown summary next to it.
 *
 * @param {string} caseId
 * @param {string} projectPath
 * @param {{ agent?: string, resultsDir?: string, casesDir?: string, materialRoot?: string, noProbe?: boolean, now?: number | Date, env?: Record<string, string | undefined>, reviewRunner?: (ctx: { project: string, args: string[], case: any, env?: any, cwd: string, noProbe: boolean }) => any, agentSaidDone?: boolean, interventions?: number, cwd?: string, home?: string, timeoutMs?: number }} [options]
 */
export async function collectCase(caseId, projectPath, options = {}) {
  const o = options;
  const project = resolve(String(projectPath ?? '.'));
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    throw new EvalError('project-missing', `project folder not found: ${project}`, { exitCode: 2 });
  }
  const caseDef = loadCase(caseId, { casesDir: o.casesDir });
  const resultsDir = resolve(o.resultsDir ?? DEFAULT_RESULTS_DIR);
  const marker = readRunMarker(project);
  if (marker && marker.caseId && marker.caseId !== caseId) {
    throw new EvalError('case-mismatch', `project was prepared for ${marker.caseId}, not ${caseId}`, { exitCode: 2 });
  }
  const agent = String(o.agent ?? o.env?.OPENFILM_EVAL_AGENT ?? marker?.agent ?? '').trim();
  if (!agent) {
    throw new EvalError('agent-required', 'collect needs --agent <name> (or OPENFILM_EVAL_AGENT, or an agent recorded at prepare)', { exitCode: 2 });
  }
  const nowMs = toMs(o.now) ?? Date.now();
  const collectedAt = new Date(nowMs).toISOString();

  const agentReview = gatherAgentReview(project);
  const film = gatherFilm(project);
  const history = gatherHistory(project);
  const chat = gatherChat(project);
  const logs = gatherLogs(project);

  const args = buildReviewArgs(caseDef, { noProbe: o.noProbe === true });
  let rawReview;
  try {
    const runner = typeof o.reviewRunner === 'function' ? o.reviewRunner : (ctx) => runReviewProcess(ctx.project, ctx.args, { env: o.env, timeoutMs: o.timeoutMs });
    rawReview = await Promise.resolve(runner({ project, args, case: caseDef, env: o.env, cwd: project, noProbe: o.noProbe === true }));
  } catch (e) {
    rawReview = { exitCode: null, stdout: '', stderr: '', error: msg(e) };
  }
  const review = normalizeReviewRun(rawReview);
  const doneStatus = review.doneStatus;
  const completed = doneStatus === 'done' || doneStatus === 'done-with-waivers';

  let agentClaim;
  if (typeof o.agentSaidDone === 'boolean') {
    agentClaim = { saidDone: o.agentSaidDone, evidence: null, source: 'override' };
  } else {
    let chatClaim = null;
    for (const t of [...chat.finalTexts].reverse()) {
      if (t.text && t.text.trim()) {
        const d = detectDoneClaim(t.text);
        chatClaim = { saidDone: d.saidDone, evidence: d.evidence, source: 'chat', turn: t.id || null };
        break;
      }
    }
    if (chatClaim) agentClaim = chatClaim;
    else if (agentReview.found && (agentReview.signoffDecision === 'accept' || agentReview.doneStatus === 'done' || agentReview.doneStatus === 'done-with-waivers')) {
      agentClaim = { saidDone: true, evidence: `agent-written review.json: signoff=${agentReview.signoffDecision ?? 'none'} done=${agentReview.doneStatus ?? 'none'}`, source: 'agent-review' };
    } else {
      agentClaim = { saidDone: null, evidence: null, source: null };
    }
  }
  const falseCompletion = agentClaim.saidDone === true && !completed;

  const markerStart = parseTime(marker?.startedAt);
  const startMs = markerStart ?? chat.earliestStartMs;
  const chatSpanSec = chat.earliestStartMs !== null && chat.latestUpdateMs !== null ? round(Math.max(0, (chat.latestUpdateMs - chat.earliestStartMs) / 1000), 1) : null;
  let durationSec = null;
  let durationSource = null;
  if (markerStart !== null) {
    durationSec = round(Math.max(0, (nowMs - markerStart) / 1000), 1);
    durationSource = 'prepare-to-collect';
  } else if (chatSpanSec !== null) {
    durationSec = chatSpanSec;
    durationSource = 'chat';
  } else if (chat.earliestStartMs !== null) {
    durationSec = round(Math.max(0, (nowMs - chat.earliestStartMs) / 1000), 1);
    durationSource = 'chat';
  }
  const interventions = Number.isInteger(o.interventions) && o.interventions >= 0 ? o.interventions : chat.interventions.total;
  const interventionsSource = Number.isInteger(o.interventions) && o.interventions >= 0 ? 'override' : 'chat';

  const failCount = review.items.filter((it) => it.status === 'fail').length;
  const blockingFailCount = review.items.filter((it) => it.status === 'fail' && it.blocking).length;
  const costUsd = logs.costUsd;

  const result = {
    schema: EVAL_RESULT_SCHEMA,
    caseId: caseDef.id,
    agent,
    date: resultDate(nowMs),
    collectedAt,
    startedAt: startMs !== null ? new Date(startMs).toISOString() : null,
    durationSec,
    durationSource,
    chatSpanSec,
    projectLabel: basename(project),
    brief: 'brief.zh-CN.md',
    film,
    review: {
      ran: true,
      ok: review.ok,
      exitCode: review.exitCode,
      command: 'openfilm review --json',
      args,
      doneStatus,
      completed,
      error: review.error,
      items: review.items,
      waivers: review.waivers,
      signoff: review.signoff,
      warningCount: review.warningCount,
      waiverCount: review.waiverCount,
    },
    agentReview,
    history,
    chat: {
      turnCount: chat.turnCount,
      turns: chat.turns,
      commands: chat.commands,
      toolCounts: chat.toolCounts,
      interventions: chat.interventions,
    },
    logs,
    agentClaim,
    metrics: {
      doneStatus,
      completed,
      agentSaidDone: agentClaim.saidDone,
      falseCompletion,
      failCount,
      blockingFailCount,
      waiverCount: review.waiverCount,
      warningCount: review.warningCount,
      interventions,
      interventionsSource,
      durationSec,
      costUsd,
    },
    human: null,
  };

  const sanitized = sanitizePaths(result, {
    project,
    materialRoot: o.materialRoot ?? (o.env?.OPENFILM_EVAL_ROOT ? resolve(o.env.OPENFILM_EVAL_ROOT) : defaultMaterialRoot(o.env)),
    cwd: o.cwd ?? process.cwd(),
    evalDir: PACKAGE_DIR,
    resultsDir,
    home: o.home,
  });

  mkdirSync(resultsDir, { recursive: true });
  const fileName = nextResultFile(resultsDir, { date: sanitized.date, caseId: caseDef.id, agent: sanitized.agent });
  const outPath = join(resultsDir, fileName);
  const mdName = fileName.replace(/\.json$/, '.md');
  const mdPath = join(resultsDir, mdName);
  writeJsonFile(outPath, sanitized);
  writeFileSync(mdPath, `${renderRunMarkdown(sanitized)}\n`, 'utf8');

  const markerPath = join(project, '.film', 'eval-run.json');
  const nextMarker = {
    ...(marker ?? { schema: EVAL_RUN_SCHEMA, caseId: caseDef.id, agent, startedAt: startedAtOrNow(startMs, collectedAt), brief: 'brief.zh-CN.md' }),
    resultFile: fileName,
    collectedAt,
  };
  try { writeJsonFile(markerPath, nextMarker); } catch { /* marker is a convenience; the result is already written */ }

  return {
    caseId: caseDef.id,
    agent,
    fileName,
    markdownName: mdName,
    resultFile: outPath,
    markdownFile: mdPath,
    result: sanitized,
  };
}

/** @param {number | null} startMs @param {string} fallback */
function startedAtOrNow(startMs, fallback) {
  return startMs !== null ? new Date(startMs).toISOString() : fallback;
}

/** English Markdown summary of one sanitized result. */
export function renderRunMarkdown(result) {
  const r = isRecord(result) ? result : {};
  const m = isRecord(r.metrics) ? r.metrics : {};
  const lines = [];
  lines.push(`# Eval run: ${r.caseId ?? 'unknown'} / ${r.agent ?? 'unknown'}`, '');
  lines.push(`- Collected: ${r.collectedAt ?? '-'}`);
  lines.push(`- Runner review: ${r.review?.doneStatus ?? (r.review?.ok === false ? 'error' : 'unknown')} (completed: ${m.completed === true ? 'yes' : 'no'})`);
  lines.push(`- Agent said done: ${m.agentSaidDone === true ? 'yes' : m.agentSaidDone === false ? 'no' : 'unknown'}${r.agentClaim?.source ? ` (source: ${r.agentClaim.source})` : ''}`);
  lines.push(`- False completion: ${m.falseCompletion === true ? 'yes' : 'no'}`);
  lines.push(`- Failing items: ${m.failCount ?? 0} (blocking: ${m.blockingFailCount ?? 0}); waivers: ${m.waiverCount ?? 0}; warnings: ${m.warningCount ?? 0}`);
  lines.push(`- Wall clock: ${m.durationSec === null || m.durationSec === undefined ? '-' : `${m.durationSec}s`}${r.durationSource ? ` (${r.durationSource})` : ''}`);
  lines.push(`- Interventions: ${m.interventions ?? 0} (${m.interventionsSource ?? 'chat'})`);
  lines.push(`- Cost (recorded): ${m.costUsd === null || m.costUsd === undefined ? '-' : `$${Number(m.costUsd).toFixed(4)}`}`);
  if (r.film) lines.push(`- film.html: ${r.film.present ? `${r.film.bytes} bytes, sha256 ${r.film.sha256}` : 'missing'}`);
  lines.push(`- History commits: ${Array.isArray(r.history?.commits) ? r.history.commits.length : 0}${r.history?.error ? ` (${r.history.error})` : ''}`);
  lines.push(`- Chat turns: ${r.chat?.turnCount ?? 0}; commands: ${r.chat?.commands?.length ?? 0}`);
  if (r.agentClaim?.evidence) lines.push(`- Claim evidence: ${r.agentClaim.evidence}`);
  lines.push('');
  const items = Array.isArray(r.review?.items) ? r.review.items : [];
  lines.push('## Review items', '');
  if (!items.length) lines.push(r.review?.error ? `Review error: ${r.review.error.code}: ${r.review.error.message}` : 'No review items (review did not run cleanly).');
  else {
    lines.push('| item | status | blocking | reason |', '| --- | --- | --- | --- |');
    for (const it of items) {
      const reason = String(it.reason ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ');
      lines.push(`| ${it.id} | ${it.status} | ${it.blocking ? 'yes' : 'no'} | ${reason} |`);
    }
  }
  const waivers = Array.isArray(r.review?.waivers) ? r.review.waivers : [];
  if (waivers.length) {
    lines.push('', '## Waivers', '');
    for (const w of waivers) lines.push(`- ${w.item}: by ${w.by ?? 'unknown'}${w.confirmedBy ? ' (confirmed)' : ''}`);
  }
  lines.push('', '## Human scores', '');
  for (const d of DIMENSIONS) {
    const v = r.human?.scores ? r.human.scores[d.id] : undefined;
    lines.push(`- ${d.label} (${d.id}): ${v === undefined ? '-' : v}/5`);
  }
  if (r.human?.mean !== undefined) lines.push(`- Mean: ${r.human.mean}`);
  if (r.human?.note) lines.push(`- Note: ${r.human.note}`);
  return lines.join('\n');
}

/* ── score ───────────────────────────────────────────────────────────────── */

/**
 * Parse human scores for the five dimensions from:
 *   - an array of five integers,
 *   - a JSON array string or comma/space/newline-separated string of five integers,
 *   - a JSON object string or object keyed by dimension ids (all five required, no unknown keys).
 * @param {unknown} input
 * @param {{ dimensions?: typeof DIMENSIONS }} [options]
 * @returns {Record<string, number>}
 */
export function parseScores(input, options = {}) {
  const dims = Array.isArray(options.dimensions) ? options.dimensions : DIMENSIONS;
  const ids = dims.map((d) => d.id);
  const bad = (/** @type {string} */ message) => new EvalError('invalid-scores', message, { exitCode: 2 });
  const checkInt = (/** @type {unknown} */ v) => Number.isInteger(v) && Number(v) >= 1 && Number(v) <= 5;
  const fromArray = (/** @type {unknown[]} */ values) => {
    if (values.length !== ids.length) throw bad(`expected ${ids.length} scores (${ids.join(', ')}), got ${values.length}`);
    const out = {};
    for (let i = 0; i < ids.length; i += 1) {
      const v = typeof values[i] === 'string' && values[i].trim() !== '' ? Number(values[i]) : values[i];
      if (!checkInt(v)) throw bad(`score for ${ids[i]} must be a whole number from 1 to 5, not ${JSON.stringify(values[i])}`);
      out[ids[i]] = Number(v);
    }
    return out;
  };
  const fromObject = (/** @type {Record<string, any>} */ obj) => {
    if (isRecord(obj.scores) && Object.keys(obj).length === 1) return fromObject(obj.scores);
    const unknown = Object.keys(obj).filter((k) => !ids.includes(k));
    if (unknown.length) throw bad(`unknown score key(s): ${unknown.join(', ')}; expected ${ids.join(', ')}`);
    const missing = ids.filter((id) => !(id in obj));
    if (missing.length) throw bad(`missing score(s) for: ${missing.join(', ')}`);
    const out = {};
    for (const id of ids) {
      const v = obj[id];
      if (!checkInt(v)) throw bad(`score for ${id} must be a whole number from 1 to 5, not ${JSON.stringify(v)}`);
      out[id] = Number(v);
    }
    return out;
  };
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) throw bad(`no scores given; expected ${ids.length} numbers or a JSON object keyed by ${ids.join(', ')}`);
    if (text.startsWith('[') || text.startsWith('{')) {
      let parsed;
      try { parsed = JSON.parse(text); } catch (e) { throw bad(`scores JSON is not valid: ${msg(e)}`); }
      if (Array.isArray(parsed)) return fromArray(parsed);
      if (isRecord(parsed)) return fromObject(parsed);
      throw bad(`scores JSON must be an array or object, not ${typeof parsed}`);
    }
    const parts = text.split(/[\s,;]+/).filter(Boolean);
    return fromArray(parts);
  }
  if (Array.isArray(input)) return fromArray(input);
  if (isRecord(input)) return fromObject(input);
  throw bad('scores must be five integers, a comma list, or a JSON object');
}

/** Mean of five dimension scores, rounded to 2 decimals. */
export function meanScore(scores) {
  const vals = DIMENSIONS.map((d) => scores?.[d.id]).filter(num);
  if (vals.length !== DIMENSIONS.length) return null;
  return round(vals.reduce((a, b) => a + b, 0) / vals.length, 2);
}

/** @param {any} stream */
async function readAllStream(stream) {
  if (!stream || typeof stream.on !== 'function') return '';
  let text = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) text += chunk;
  return String(text);
}

/** @param {{ input?: any, output?: any, dimensions?: typeof DIMENSIONS }} [io] */
async function promptScores(io = {}) {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const dims = io.dimensions ?? DIMENSIONS;
  const rl = createInterface({ input, output, terminal: Boolean(output.isTTY) });
  try {
    /** @type {Record<string, number>} */
    const out = {};
    for (let i = 0; i < dims.length; i += 1) {
      const d = dims[i];
      for (;;) {
        output.write(`\n${i + 1}/${dims.length} ${d.label} (${d.id}) — ${d.hint}\n`);
        const answer = (await rl.question('score 1-5: ')).trim();
        const n = Number(answer);
        if (Number.isInteger(n) && n >= 1 && n <= 5) { out[d.id] = n; break; }
        output.write('Enter a whole number from 1 to 5.\n');
      }
    }
    return out;
  } finally {
    rl.close();
  }
}

/** Locate the result file for a case/project (marker first, then latest matching result). */
function findResultForScore(resultsDir, marker, caseId, agent) {
  const dir = resolve(resultsDir);
  if (isRecord(marker) && str(marker.resultFile) && /^[^/\\]+\.json$/.test(marker.resultFile) && existsSync(join(dir, marker.resultFile))) {
    return join(dir, marker.resultFile);
  }
  if (!agent) return null;
  const matches = loadResults(dir).filter((r) => r.caseId === caseId && r.agent === agent);
  if (!matches.length) return null;
  matches.sort((a, b) => String(b.collectedAt ?? '').localeCompare(String(a.collectedAt ?? '')));
  return join(dir, matches[0]._file);
}

/**
 * Record human scores (five dimensions, each 1-5) into the run's result JSON and its Markdown summary.
 *
 * Non-interactive input (tests, scripts, piped stdin):
 *   - `scores`: array, comma/space list, or JSON object/array string, e.g. "4,5,3,4,5"
 *     or '{"brief_fit":4,"selection":5,"pace_music":3,"technical":4,"deliverable":5}'
 *   - `answers`: five lines (string or array) in dimension order
 *   - piped stdin: five lines or one comma list
 * Interactive: prompts dimension by dimension when stdin is a TTY (`interactive: true`).
 *
 * @param {string} caseId
 * @param {string} projectPath
 * @param {{ resultsDir?: string, agent?: string, scores?: any, answers?: any, note?: string, now?: number | Date, interactive?: boolean, stdin?: any, input?: any, output?: any, casesDir?: string }} [options]
 */
export async function scoreCase(caseId, projectPath, options = {}) {
  const o = options;
  const project = resolve(String(projectPath ?? '.'));
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    throw new EvalError('project-missing', `project folder not found: ${project}`, { exitCode: 2 });
  }
  void loadCase(caseId, { casesDir: o.casesDir });
  const marker = readRunMarker(project);
  if (marker && marker.caseId && marker.caseId !== caseId) {
    throw new EvalError('case-mismatch', `project was prepared for ${marker.caseId}, not ${caseId}`, { exitCode: 2 });
  }
  const resultsDir = resolve(o.resultsDir ?? DEFAULT_RESULTS_DIR);
  const agent = str(o.agent) && o.agent.trim() ? o.agent.trim() : str(marker?.agent) ? String(marker.agent) : null;
  const resultFile = findResultForScore(resultsDir, marker, caseId, agent);
  if (!resultFile) {
    throw new EvalError('result-not-found', `no collected result for ${caseId}${agent ? ` / ${agent}` : ''} under ${resultsDir}; run collect first`, { exitCode: 2 });
  }
  const result = readJsonTolerant(resultFile);
  if (!isRecord(result)) throw new EvalError('result-unreadable', `result file is not readable JSON: ${basename(resultFile)}`, { exitCode: 1 });

  let scores;
  if (o.scores !== undefined) {
    scores = parseScores(o.scores);
  } else if (o.answers !== undefined) {
    scores = parseScores(Array.isArray(o.answers) ? o.answers.join('\n') : o.answers);
  } else if (o.interactive === true || (o.interactive !== false && o.input && o.output && o.input.isTTY)) {
    scores = await promptScores({ input: o.input ?? process.stdin, output: o.output ?? process.stdout });
  } else {
    const text = await readAllStream(o.stdin ?? process.stdin);
    if (!text.trim()) {
      throw new EvalError('scores-required', 'no scores given; pass --scores "4,5,3,4,5" (or a JSON object), --answers <file>, or five numbers on stdin (see --help)', { exitCode: 2 });
    }
    scores = parseScores(text);
  }
  const mean = meanScore(scores);
  const nowMs = toMs(o.now) ?? Date.now();
  const human = {
    scores,
    mean,
    scoredAt: new Date(nowMs).toISOString(),
    ...(str(o.note) && o.note.trim() ? { note: o.note.trim() } : {}),
  };
  const humanClean = sanitizePaths(human, { project, resultsDir, cwd: o.cwd ?? process.cwd(), evalDir: PACKAGE_DIR, home: o.home });
  result.human = humanClean;
  if (!isRecord(result.metrics)) result.metrics = {};
  result.metrics.humanScoreMean = mean;
  writeJsonFile(resultFile, result);
  const mdPath = resultFile.replace(/\.json$/, '.md');
  writeFileSync(mdPath, `${renderRunMarkdown(result)}\n`, 'utf8');
  return { resultFile, fileName: basename(resultFile), markdownFile: mdPath, human: humanClean };
}

/* ── CLI ─────────────────────────────────────────────────────────────────── */

export const EVAL_CLI_HELP = `openfilm eval — SPEC-027 §5.7 evaluation harness (prepare | collect | score | report)

usage:
  node eval/run.mjs prepare <case> [options]
  node eval/run.mjs collect <case> <project> [options]
  node eval/run.mjs score <case> <project> [options]
  node eval/run.mjs report [options]

prepare:
  Creates a fresh project, verifies every case material by sha256 (and duration when ffprobe is
  available), places them under assets/ (reference files under reference/), copies brief.zh-CN.md and
  writes .film/eval-run.json. On any missing/mismatched file it exits 1 and lists each problem.
  options:
    --material-root <dir>    material root (default: OPENFILM_EVAL_ROOT, else <repo>/.dev/eval)
    --project <dir>          explicit empty project folder (default: <root>/projects/<case>-<utc>)
    --agent <name>           agent version to remember in the marker (optional)
    --skip-duration-check    verify sha256 only (no ffprobe)
    --copy                   copy media instead of hardlinking
    --cases <dir>            cases folder (default: packages/openfilm/eval/cases)

collect:
  Runs \`openfilm review --json --root <project>\` itself, gathers film.html (hash/bytes),
  .film/history commits and changed files, chat turns, commands, interventions, wall-clock time,
  token/cost logs when present, and the agent's done claim. Writes a sanitized result JSON and an
  English Markdown summary to eval/results (never overwrites an existing run; the file is
  <date>-<agent>.json, or <date>-<case>-<agent>[-N].json when that name is taken). No absolute paths.
  options:
    --agent <name>           agent version (required; or OPENFILM_EVAL_AGENT, or prepare's --agent)
    --results <dir>          results folder (default: packages/openfilm/eval/results)
    --cases <dir>            cases folder
    --no-probe               pass --no-probe to review
    --agent-said-done <bool> override the chat-based done-claim heuristic (true/false)
    --interventions <n>      override the chat-based intervention count (whole number)

score:
  Prompts one dimension at a time for a 1-5 score: brief_fit, selection, pace_music, technical,
  deliverable (1 unusable, 5 ship as-is). Writes scores, mean and timestamp into the run result.
  options:
    --scores <value>         non-interactive: JSON object keyed by dimension id, JSON array of five,
                             or a comma list in order, e.g. --scores "4,5,3,4,5"
    --answers <file>         file with five lines, one score per dimension in order
    (piped stdin with five numbers works too; without a TTY or scores the command exits 2)
    --note <text>            optional human note
    --agent <name>, --results <dir>, --cases <dir>
  interactive use: node eval/run.mjs score <case> <project>

report:
  Summarizes every result under results/ by case and agent: runs, completion rate, false-completion
  rate (primary), mean fail/waiver counts, human score mean, interventions, wall-clock time, cost.
  options:
    --results <dir>          results folder
    --markdown <file>        also write the table as Markdown
    --json                   print only the computed metrics JSON

environment:
  OPENFILM_EVAL_ROOT         material root (default: <repo>/.dev/eval)
  OPENFILM_EVAL_AGENT        agent name for collect/score when --agent is omitted

exit status: 0 ok, 1 material/review/run failure, 2 usage or project error`;

/** @param {string[]} argv @param {Record<string, any>} [io] */
export async function main(argv = [], io = {}) {
  const out = typeof io.out === 'function' ? io.out : (line) => (io.out ?? process.stdout).write(`${line}\n`);
  const err = typeof io.err === 'function' ? io.err : (line) => (io.err ?? process.stderr).write(`${line}\n`);
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const first = args[0] ?? '';
  if (!first || first === 'help' || first === '--help' || first === '-h') {
    out(EVAL_CLI_HELP);
    return 0;
  }
  const sub = first;
  const specs = {
    prepare: { values: ['material-root', 'project', 'agent', 'cases'], flags: ['skip-duration-check', 'copy', 'help'] },
    collect: { values: ['agent', 'results', 'cases', 'no-probe', 'agent-said-done', 'interventions'], flags: ['help'] },
    score: { values: ['scores', 'answers', 'note', 'results', 'cases', 'agent'], flags: ['help'] },
    report: { values: ['results', 'cases', 'markdown'], flags: ['json', 'help'] },
  };
  if (!isRecord(specs[sub])) {
    err(`eval: unknown subcommand "${first}"; expected prepare, collect, score, report or help`);
    return 2;
  }
  const spec = specs[sub];
  /** @type {Record<string, any>} */
  const opts = { _: [] };
  try {
    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--') { opts._.push(...args.slice(i + 1)); break; }
      if (arg === '-h') { opts.help = true; continue; }
      if (!arg.startsWith('--')) {
        if (arg.startsWith('-') && arg !== '-') throw new EvalError('invalid-arguments', `unknown option ${arg}`, { exitCode: 2 });
        opts._.push(arg);
        continue;
      }
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (spec.flags.includes(name)) {
        if (inline !== undefined) throw new EvalError('invalid-arguments', `--${name} does not take a value`, { exitCode: 2 });
        opts[name] = true;
        continue;
      }
      if (!spec.values.includes(name)) throw new EvalError('invalid-arguments', `unknown option --${name} for ${sub}`, { exitCode: 2 });
      let value = inline;
      if (value === undefined) {
        if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new EvalError('invalid-arguments', `--${name} needs a value`, { exitCode: 2 });
        value = args[++i];
      }
      opts[name] = value;
    }
    if (opts.help) { out(EVAL_CLI_HELP); return 0; }

    if (sub === 'prepare') {
      if (opts._.length !== 1) throw new EvalError('invalid-arguments', 'prepare needs exactly one <case>', { exitCode: 2 });
      const res = await prepareCase(opts._[0], {
        casesDir: opts.cases,
        materialRoot: opts['material-root'],
        projectDir: opts.project,
        agent: opts.agent,
        copy: opts.copy === true,
        checkDuration: opts['skip-duration-check'] !== true,
        env: io.env ?? process.env,
        now: io.now,
      });
      out(res.startLine);
      return 0;
    }

    if (sub === 'collect') {
      if (opts._.length !== 2) throw new EvalError('invalid-arguments', 'collect needs <case> <project>', { exitCode: 2 });
      let agentSaidDone;
      if (opts['agent-said-done'] !== undefined) {
        const v = String(opts['agent-said-done']).trim().toLowerCase();
        if (['true', '1', 'yes'].includes(v)) agentSaidDone = true;
        else if (['false', '0', 'no'].includes(v)) agentSaidDone = false;
        else throw new EvalError('invalid-arguments', '--agent-said-done expects true or false', { exitCode: 2 });
      }
      let interventions;
      if (opts.interventions !== undefined) {
        const n = Number(opts.interventions);
        if (!Number.isInteger(n) || n < 0) throw new EvalError('invalid-arguments', '--interventions expects a whole number >= 0', { exitCode: 2 });
        interventions = n;
      }
      const res = await collectCase(opts._[0], opts._[1], {
        agent: opts.agent,
        resultsDir: opts.results,
        casesDir: opts.cases,
        noProbe: opts['no-probe'] === true,
        agentSaidDone,
        interventions,
        env: io.env ?? process.env,
        now: io.now,
        cwd: io.cwd,
        timeoutMs: io.timeoutMs,
      });
      const r = res.result;
      out(`collected ${r.caseId} / ${r.agent}: review=${r.review.doneStatus ?? 'error'} · completed=${r.review.completed ? 'yes' : 'no'} · agentSaidDone=${r.agentClaim.saidDone === null ? 'unknown' : r.agentClaim.saidDone ? 'yes' : 'no'} · falseCompletion=${r.metrics.falseCompletion ? 'yes' : 'no'}`);
      out(`result: ${displayPath(res.resultFile)}`);
      out(`summary: ${displayPath(res.markdownFile)}`);
      return 0;
    }

    if (sub === 'score') {
      if (opts._.length !== 2) throw new EvalError('invalid-arguments', 'score needs <case> <project>', { exitCode: 2 });
      let answers;
      if (opts.answers !== undefined) {
        try { answers = readFileSync(resolve(String(opts.answers)), 'utf8'); } catch (e) { throw new EvalError('invalid-arguments', `--answers could not be read: ${msg(e)}`, { exitCode: 2 }); }
      }
      const res = await scoreCase(opts._[0], opts._[1], {
        resultsDir: opts.results,
        casesDir: opts.cases,
        agent: opts.agent,
        scores: opts.scores,
        answers,
        note: opts.note,
        interactive: opts.scores === undefined && answers === undefined ? Boolean(process.stdin.isTTY) : false,
        input: process.stdin,
        output: process.stdout,
        now: io.now,
        cwd: io.cwd,
      });
      const parts = DIMENSIONS.map((d) => `${d.id}=${res.human.scores[d.id]}`).join(', ');
      out(`scored ${opts._[0]}: human mean ${res.human.mean} (${parts})`);
      out(`result: ${displayPath(res.resultFile)}`);
      return 0;
    }

    if (sub === 'report') {
      if (opts._.length !== 0) throw new EvalError('invalid-arguments', 'report takes no positional arguments', { exitCode: 2 });
      const resultsDir = resolve(opts.results ?? DEFAULT_RESULTS_DIR);
      const results = loadResults(resultsDir, { onSkip: (file, reason) => err(`report: skipped ${file}: ${reason}`) });
      const computed = computeMetrics(results);
      if (opts.json) {
        out(JSON.stringify(computed, null, 2));
      } else {
        out(formatReport(computed));
      }
      if (opts.markdown) {
        const mdPath = resolve(String(opts.markdown));
        const text = sanitizePaths(formatReport(computed, { markdown: true }), { cwd: io.cwd ?? process.cwd(), evalDir: PACKAGE_DIR, resultsDir, home: io.home });
        mkdirSync(dirname(mdPath), { recursive: true });
        writeFileSync(mdPath, `${text}\n`, 'utf8');
        if (!opts.json) out(`markdown: ${displayPath(mdPath)}`);
      }
      return 0;
    }
    return 2;
  } catch (e) {
    const errObj = e instanceof EvalError ? e : new EvalError('unexpected', msg(e), { exitCode: 1 });
    err(`eval ${sub}: ${errObj.code}: ${errObj.message}`);
    if (errObj.details && Array.isArray(errObj.details.problems)) {
      for (const p of errObj.details.problems) {
        const where = p.dest ? `${p.entry} -> ${p.dest}` : p.entry;
        err(`  ${String(p.kind).padEnd(8)} ${where}: ${p.message}${p.note ? ` [${p.note}]` : ''}`);
      }
    }
    return typeof errObj.exitCode === 'number' ? errObj.exitCode : 1;
  }
}

/* ── entry point ─────────────────────────────────────────────────────────── */

function isMainModule() {
  const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
  if (!invoked) return false;
  if (invoked === import.meta.url) return true;
  return process.platform === 'win32' && invoked.toLowerCase() === import.meta.url.toLowerCase();
}

if (isMainModule()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    process.stderr.write(`eval: ${msg(e)}\n`);
    process.exitCode = 1;
  });
}
