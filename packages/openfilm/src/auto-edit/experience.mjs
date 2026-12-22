/**
 * Experience library (R-535 / SPEC-031 §8): versioned local case packages, two-phase source revocation with a
 * monotonic global ledger, scoped retrieval with route fusion (RRF), per-task feedback, and held-out eval leakage
 * checks.
 *
 * Storage layout under the experience `home` (managed by OpenFilm; user source files are never touched):
 *
 *   home/current.json                         current package pointer per scope: { pointers: { public: { packageId, version } } }
 *   home/packages/<packageId>/<version>/      manifest.json, cards.jsonl, cases.jsonl (+ optional sources.jsonl)
 *   home/revocation-ledger.json               { revocationLedgerRev, sources: { [sourceId]: { state: 'revoking'|'revoked', ... } } }
 *   home/index/refs.json                      reference tables: source -> caseIds -> cardIds (rebuildable)
 *   home/cache/, home/derived/                rebuildable indexes, vectors and caches (cascade-cleaned on revocation)
 *
 * Home resolution: an explicit `home` wins, then `OPENFILM_EXPERIENCE_HOME`, then `<root>/.film/experience` when a
 * project root is given (tests stay in temp dirs), else `<studioHomeDir()>/experience`. Reads never create files.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { studioHomeDir } from '../locations.mjs';
import {
  AutoEditError, hashCanonical, isoNow, sha256Hex, writeJsonAtomic, writeAtomic,
  findProjectRoot, safeProjectPath, shortId,
} from './core.mjs';

export const EXPERIENCE_SCHEMA = 'openfilm.experience/1';
export const PACKAGE_SCHEMA = 'openfilm.experience.package/1';
export const CURRENT_SCHEMA = 'openfilm.experience.current/1';
export const LOAD_SCHEMA = 'openfilm.experience.load/1';
export const INSTALL_SCHEMA = 'openfilm.experience.install/1';
export const REVOCATION_SCHEMA = 'openfilm.experience.revocation/1';
export const REFS_SCHEMA = 'openfilm.experience.refs/1';
export const CARD_SCHEMA = 'openfilm.experience.card/1';
export const FEEDBACK_SCHEMA = 'openfilm.experience.feedback/1';
export const FEEDBACK_SUMMARY_SCHEMA = 'openfilm.experience.feedback-summary/1';
export const LEAKAGE_SCHEMA = 'openfilm.experience.leakage/1';

export const EVENT_KINDS = /** @type {const} */ (['retrieved', 'provided', 'tried', 'adopted', 'reverted']);
export const RRF_K = 60;
export const RRF_TOP = 20;
export const ROUTES = ['text', 'structure'];

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const CARD_STATES_PUBLISHED = new Set(['published']);
const BAD_VALIDATION = new Set(['retracted', 'invalid', 'withdrawn', 'rejected']);
const SCOPE_RANK = { personal: 0, team: 1, public: 2 };

/** Where experience data lives for a root / explicit home. Never creates anything. */
export function resolveExperienceHome({ root, home } = {}) {
  if (home) return resolve(String(home));
  if (process.env.OPENFILM_EXPERIENCE_HOME) return resolve(process.env.OPENFILM_EXPERIENCE_HOME);
  if (root) return join(resolve(root), '.film', 'experience');
  return join(studioHomeDir(), 'experience');
}

/** Default user-data experience home (no project needed). */
export const experienceHome = () => resolveExperienceHome({});

const dirOf = (home) => ({
  home,
  packages: join(home, 'packages'),
  current: join(home, 'current.json'),
  ledger: join(home, 'revocation-ledger.json'),
  index: join(home, 'index'),
  refs: join(home, 'index', 'refs.json'),
  cache: join(home, 'cache'),
  derived: join(home, 'derived'),
});

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const uniq = (list) => [...new Set(list)];

function assertId(value, where) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new AutoEditError('invalid-argument', `${where} must match ${ID_RE}`, { where, expected: 'id', actual: value ?? null, exitCode: 2 });
  }
  return value;
}

function normalizeDigest(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(s)) return `sha256:${s}`;
  if (/^sha256:[0-9a-f]{64}$/.test(s)) return s;
  return null;
}

const sha256Bytes = (data) => `sha256:${sha256Hex(data)}`;

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function readJsonOrNull(file) {
  try { return await readJson(file); } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
    throw e;
  }
}

function parseJsonl(text, label) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try { out.push(JSON.parse(line)); }
    catch (e) { throw new Error(`${label}-parse-error line ${i + 1}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return out;
}

const toJsonl = (items) => (items.length ? `${items.map((x) => JSON.stringify(x)).join('\n')}\n` : '');

/* ── data-shape helpers ──────────────────────────────────────────────────── */

export function sourceRefsOf(/** @type {any} */ item) {
  if (!item || typeof item !== 'object') return [];
  const refs = [];
  if (typeof item.sourceId === 'string') refs.push(item.sourceId);
  for (const r of asArray(item.sourceRefs ?? item.sources)) {
    if (typeof r === 'string') refs.push(r);
    else if (r && typeof r.sourceId === 'string') refs.push(r.sourceId);
  }
  for (const r of asArray(item.sourceIds)) if (typeof r === 'string') refs.push(r);
  if (typeof item.source === 'string') refs.push(item.source);
  return uniq(refs);
}

function normalizeRevocations(raw) {
  const sources = new Set();
  const cards = new Set();
  const cases = new Set();
  if (Array.isArray(raw)) {
    for (const r of raw) {
      if (typeof r === 'string') sources.add(r);
      else if (r && typeof r === 'object') {
        if (typeof r.sourceId === 'string') sources.add(r.sourceId);
        if (typeof r.source === 'string') sources.add(r.source);
        if (typeof r.cardId === 'string') cards.add(r.cardId);
        if (typeof r.caseId === 'string') cases.add(r.caseId);
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const r of asArray(/** @type {any} */ (raw).sources)) sources.add(typeof r === 'string' ? r : r?.sourceId);
    for (const r of asArray(/** @type {any} */ (raw).cards)) cards.add(typeof r === 'string' ? r : r?.cardId);
    for (const r of asArray(/** @type {any} */ (raw).cases)) cases.add(typeof r === 'string' ? r : r?.caseId);
    for (const r of asArray(/** @type {any} */ (raw).sourceIds)) sources.add(r);
  }
  sources.delete(undefined);
  cards.delete(undefined);
  cases.delete(undefined);
  return { sources: [...sources].filter((x) => typeof x === 'string'), cards: [...cards].filter((x) => typeof x === 'string'), cases: [...cases].filter((x) => typeof x === 'string') };
}

function localRevokedOf(manifest) {
  const raw = manifest?.revocations ?? manifest?.revoked ?? null;
  return normalizeRevocations(raw);
}

function contentEntry(manifest, key) {
  const c = manifest?.contents?.[key];
  if (!c) return null;
  if (typeof c === 'string') return { path: `${key}.jsonl`, sha256: normalizeDigest(c), count: null };
  return {
    path: typeof c.path === 'string' && c.path ? c.path.replace(/\\/g, '/') : `${key}.jsonl`,
    sha256: normalizeDigest(c.sha256 ?? c.hash ?? c.contentHash ?? c.digest),
    count: Number.isInteger(c.count) ? c.count : null,
  };
}

function manifestRevocationVersion(manifest) {
  return manifest?.revocationLedgerRev ?? manifest?.revocationVersion ?? manifest?.revocationsVersion ?? 0;
}

const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Lexical safety check for a manifest-derived relative path: rejects empty/NUL, absolute, drive and UNC paths, `..`
 * traversal, Windows ADS (`:`), reserved device names and paths that do not name a file (`"."` only).
 * @param {unknown} rel @returns {string | null}
 */
function manifestRelPathError(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return 'a manifest path must be a non-empty relative path';
  const slashed = rel.replace(/\\/g, '/');
  if (slashed.startsWith('/') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || /^[\\/]{2}/.test(rel)) return 'absolute, drive and UNC paths are not allowed';
  let any = false;
  for (const seg of slashed.split('/')) {
    if (!seg || seg === '.') continue;
    any = true;
    if (seg === '..') return '".." is not allowed in a manifest path';
    if (seg.includes(':')) return 'Windows ADS streams are not allowed';
    if (RESERVED_WIN.test(seg.replace(/[. ]+$/, ''))) return 'reserved device names are not allowed';
  }
  return any ? null : 'a manifest path must name a file inside the package';
}

/** Validation error codes for unsafe manifest-derived paths in `contents` (cards, cases, sources). */
function manifestPathErrors(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return errors;
  for (const key of ['cards', 'cases']) {
    const entry = contentEntry(manifest, key);
    if (entry && manifestRelPathError(entry.path)) errors.push(`path-denied:${key}`);
  }
  const sources = manifest.contents?.sources;
  if (sources && typeof sources === 'object' && sources.path != null && manifestRelPathError(String(sources.path))) errors.push('path-denied:sources');
  return errors;
}

/**
 * Resolve a manifest-derived relative path under a package directory. Combines lexical checks with
 * `safeProjectPath` (realpath containment) so traversal, absolute/drive/UNC paths, ADS, reserved names and symlink
 * escapes outside the package directory are rejected with a typed `path-denied` AutoEditError. Missing paths throw
 * `path-missing` when `allowMissing` is false.
 * @param {string} dir @param {unknown} rel @param {{ allowMissing?: boolean, where?: string }} [options]
 */
async function resolveManifestPath(dir, rel, { allowMissing = true, where = 'path' } = {}) {
  const reason = manifestRelPathError(rel);
  const label = typeof rel === 'string' ? rel : String(rel);
  if (reason) throw new AutoEditError('path-denied', `path-denied: manifest ${where}: ${reason}`, { where: label, exitCode: 2 });
  const slashed = /** @type {string} */ (rel).replace(/\\/g, '/');
  try {
    return await safeProjectPath(dir, slashed, { allowMissing });
  } catch (e) {
    if (e instanceof AutoEditError && e.code === 'path-denied') {
      throw new AutoEditError('path-denied', `path-denied: manifest ${where}: ${e.message}`, { where: label, exitCode: 2 });
    }
    throw e;
  }
}

/**
 * Validate a package's manifest, cards, cases and sources. Pure; returns errors rather than throwing.
 * @param {{ manifest: any, cards: any[], cases: any[], sources?: any[], fileDigests?: Record<string, string> }} input
 */
export function validatePackageData({ manifest, cards = [], cases = [], sources = [], fileDigests = {} }) {
  const errors = [];
  const fail = (/** @type {string} */ msg) => { errors.push(msg); };
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['manifest-invalid'], package: null };
  }
  if (manifest.schema != null && manifest.schema !== PACKAGE_SCHEMA) fail(`manifest-schema: expected ${PACKAGE_SCHEMA}`);
  const packageId = manifest.packageId ?? manifest.id;
  if (typeof packageId !== 'string' || !ID_RE.test(packageId)) fail('manifest-invalid: packageId');
  const versionRaw = manifest.version ?? 1;
  const version = typeof versionRaw === 'number' ? versionRaw : Number(versionRaw);
  if (!Number.isInteger(version) || version < 1) fail('manifest-invalid: version');
  const scope = typeof manifest.scope === 'string' && manifest.scope ? manifest.scope : 'public';
  const revocationLedgerRev = manifestRevocationVersion(manifest);
  if (!Number.isInteger(revocationLedgerRev) || revocationLedgerRev < 0) fail('manifest-invalid: revocationLedgerRev');
  for (const key of ['cards', 'cases']) {
    const entry = contentEntry(manifest, key);
    if (!entry) { fail(`missing-content-digest:${key}`); continue; }
    if (manifestRelPathError(entry.path)) fail(`path-denied:${key}`);
    if (!entry.sha256) fail(`invalid-content-digest:${key}`);
    const actual = fileDigests[entry.path] ?? fileDigests[key];
    if (actual && normalizeDigest(actual) !== entry.sha256) fail(`digest-mismatch:${key}`);
  }
  const sourcesContents = manifest.contents?.sources;
  if (sourcesContents && typeof sourcesContents === 'object' && sourcesContents.path != null && manifestRelPathError(String(sourcesContents.path))) {
    fail('path-denied:sources');
  }
  if (fileDigests && typeof fileDigests === 'object') {
    let badDigestPath = false;
    for (const key of Object.keys(fileDigests)) {
      if (manifestRelPathError(key)) badDigestPath = true;
    }
    if (badDigestPath) fail('path-denied:fileDigests');
  }
  if (!Array.isArray(cards)) { fail('cards-not-array'); cards = []; }
  if (!Array.isArray(cases)) { fail('cases-not-array'); cases = []; }
  if (!Array.isArray(sources)) { fail('sources-not-array'); sources = []; }

  const sourceIds = new Set();
  for (const [i, s] of sources.entries()) {
    if (!s || typeof s !== 'object' || typeof s.sourceId !== 'string' || !s.sourceId) { fail(`source-invalid:${i}`); continue; }
    if (sourceIds.has(s.sourceId)) fail(`duplicate-source:${s.sourceId}`);
    sourceIds.add(s.sourceId);
    if (s.authorization != null && (typeof s.authorization !== 'object' || Array.isArray(s.authorization))) fail(`source-authorization-invalid:${s.sourceId}`);
  }
  const haveSources = sourceIds.size > 0;

  const caseIds = new Set();
  for (const [i, c] of cases.entries()) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) { fail(`case-invalid:${i}`); continue; }
    if (typeof c.caseId !== 'string' || !c.caseId) { fail(`case-missing-caseId:${i}`); continue; }
    if (caseIds.has(c.caseId)) fail(`duplicate-case:${c.caseId}`);
    caseIds.add(c.caseId);
    if (c.sourceId != null && typeof c.sourceId !== 'string') fail(`case-invalid-sourceId:${c.caseId}`);
    if (haveSources) {
      for (const ref of sourceRefsOf(c)) if (!sourceIds.has(ref)) fail(`dangling-source:${c.caseId}->${ref}`);
    }
  }
  const cardKeys = new Set();
  for (const [i, c] of cards.entries()) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) { fail(`card-invalid:${i}`); continue; }
    if (typeof c.cardId !== 'string' || !c.cardId) { fail(`card-missing-cardId:${i}`); continue; }
    const cv = c.version ?? 1;
    const cvNum = typeof cv === 'number' ? cv : Number(cv);
    if (!Number.isInteger(cvNum) || cvNum < 1) fail(`card-invalid-version:${c.cardId}`);
    const key = `${c.cardId}@${cvNum}`;
    if (cardKeys.has(key)) fail(`duplicate-card:${key}`);
    cardKeys.add(key);
    if (typeof c.state !== 'string' || !c.state) fail(`card-missing-state:${c.cardId}`);
    for (const field of ['supportCaseIds', 'counterCaseIds']) {
      if (c[field] == null) continue;
      if (!Array.isArray(c[field])) { fail(`card-invalid-${field}:${c.cardId}`); continue; }
      for (const id of c[field]) {
        if (typeof id !== 'string' || !caseIds.has(id)) fail(`dangling-case-ref:${c.cardId}->${String(id)}`);
      }
    }
    if (haveSources) {
      for (const ref of sourceRefsOf(c)) if (!sourceIds.has(ref)) fail(`dangling-source:${c.cardId}->${ref}`);
    }
  }
  if (errors.length) return { ok: false, errors, package: null };
  return {
    ok: true,
    errors: [],
    package: {
      packageId,
      version,
      scope,
      revocationLedgerRev,
      manifest,
      cards,
      cases,
      sources,
      localRevoked: localRevokedOf(manifest),
      modelVersions: manifest.modelVersions ?? manifest.models ?? {},
      indexVersion: manifest.indexVersion ?? null,
      expiresAt: typeof manifest.expiresAt === 'string' ? manifest.expiresAt : null,
    },
  };
}

/* ── package loading ─────────────────────────────────────────────────────── */

async function listPackageDirs(home) {
  const root = join(home, 'packages');
  /** @type {{ dir: string, packageIdHint: string | null, versionHint: string | null }[]} */
  const out = [];
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const p1 = join(root, e.name);
    if (existsSync(join(p1, 'manifest.json'))) { out.push({ dir: p1, packageIdHint: null, versionHint: null }); continue; }
    let subs;
    try { subs = await readdir(p1, { withFileTypes: true }); } catch { continue; }
    for (const s of subs) {
      if (!s.isDirectory() || s.name.startsWith('.')) continue;
      const p2 = join(p1, s.name);
      if (existsSync(join(p2, 'manifest.json'))) out.push({ dir: p2, packageIdHint: e.name, versionHint: s.name });
    }
  }
  return out;
}

async function readPackageFromDir(dir) {
  let manifest;
  try { manifest = await readJson(join(dir, 'manifest.json')); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') throw new Error('manifest-missing');
    throw new Error(`manifest-unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('manifest-invalid');
  const fileDigests = {};
  const fileTexts = {};
  const loadJsonl = async (/** @type {'cards'|'cases'} */ key) => {
    const entry = contentEntry(manifest, key);
    const rel = entry?.path ?? `${key}.jsonl`;
    let abs;
    try { abs = await resolveManifestPath(dir, rel, { allowMissing: false, where: `contents.${key}` }); }
    catch (e) {
      if (e instanceof AutoEditError && e.code === 'path-missing') throw new Error(`content-missing:${key}`);
      throw e;
    }
    let data;
    try { data = await readFile(abs); }
    catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') throw new Error(`content-missing:${key}`);
      throw new Error(`content-unreadable:${key}`);
    }
    const digest = sha256Bytes(data);
    fileDigests[key] = digest;
    fileDigests[rel] = digest;
    const text = data.toString('utf8');
    fileTexts[key] = text;
    return parseJsonl(text, key);
  };
  const cards = await loadJsonl('cards');
  const cases = await loadJsonl('cases');
  const sources = [];
  if (manifest.sources != null) {
    if (!Array.isArray(manifest.sources)) throw new Error('sources-not-array');
    sources.push(...manifest.sources);
  }
  /* optional sources.jsonl alongside the manifest */
  let sourcesText = null;
  const sourcesEntry = manifest.contents?.sources;
  const sourcesRel = typeof sourcesEntry === 'string' ? 'sources.jsonl' : (sourcesEntry?.path ?? 'sources.jsonl');
  let sourcesAbs = null;
  try { sourcesAbs = await resolveManifestPath(dir, sourcesRel, { allowMissing: false, where: 'contents.sources' }); }
  catch (e) {
    if (!(e instanceof AutoEditError && e.code === 'path-missing')) throw e;
  }
  if (sourcesAbs) {
    let data = null;
    try { data = await readFile(sourcesAbs); }
    catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw new Error('content-unreadable:sources');
    }
    if (data) {
      sourcesText = data.toString('utf8');
      if (sourcesEntry && typeof sourcesEntry === 'object' && sourcesEntry.sha256) {
        const want = normalizeDigest(sourcesEntry.sha256);
        if (want && sha256Bytes(data) !== want) throw new Error('digest-mismatch:sources');
      }
      for (const s of parseJsonl(sourcesText, 'sources')) sources.push(s);
    }
  }
  const checked = validatePackageData({ manifest, cards, cases, sources, fileDigests });
  if (!checked.ok) throw new Error(checked.errors.join('; '));
  const entry = checked.package;
  for (const key of ['cards', 'cases']) {
    const ce = contentEntry(manifest, key);
    if (ce?.count != null && ce.count !== entry[key].length) throw new Error(`count-mismatch:${key}`);
  }
  return { ...entry, dir, fileTexts, sourcesText };
}

async function readPointers(home) {
  const file = join(home, 'current.json');
  let raw;
  try { raw = await readJson(file); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return { present: false, pointers: null, warnings: [] };
    return { present: true, pointers: {}, warnings: [{ code: 'current-invalid', message: `current.json is unreadable: ${e instanceof Error ? e.message : String(e)}` }] };
  }
  /** @type {Record<string, { packageId: string, version: number }>} */
  const pointers = {};
  const warnings = [];
  const p = raw?.pointers;
  if (Array.isArray(p)) {
    for (const item of p) {
      if (item && typeof item.scope === 'string' && typeof item.packageId === 'string') pointers[item.scope] = { packageId: item.packageId, version: Number(item.version ?? 1) };
    }
  } else if (p && typeof p === 'object') {
    for (const [scope, item] of Object.entries(p)) {
      if (item && typeof item === 'object' && typeof (/** @type {any} */ (item).packageId) === 'string') pointers[scope] = { packageId: /** @type {any} */ (item).packageId, version: Number(/** @type {any} */ (item).version ?? 1) };
    }
  } else if (p !== undefined) {
    warnings.push({ code: 'current-invalid', message: 'current.json has no valid pointers' });
  }
  return { present: true, pointers, warnings };
}

function pickActive(pkg, pointers, pointersPresent) {
  if (pointersPresent) {
    const ptr = pointers?.[pkg.scope];
    return Boolean(ptr && ptr.packageId === pkg.packageId && Number(ptr.version) === Number(pkg.version));
  }
  return false;
}

/**
 * Read installed packages and current pointers, validate content digests and references. A corrupt package is
 * reported in `unavailable` with a reason; it never throws and never stops the editor.
 * @param {{ home?: string, root?: string, now?: number }} [options]
 */
export async function loadPackages({ home, root } = {}) {
  const h = resolveExperienceHome({ home, root });
  const dirs = dirOf(h);
  /** @type {any[]} */
  const packages = [];
  /** @type {any[]} */
  const unavailable = [];
  /** @type {any[]} */
  const warnings = [];
  let ledger;
  try {
    ledger = await loadRevocationLedger({ home: h });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    warnings.push({ code: 'revocation-ledger-unavailable', message });
    return {
      schema: LOAD_SCHEMA, home: h, packages: [], unavailable: [{ reason: `revocation-ledger-unavailable: ${message}` }],
      pointers: {}, revocationLedgerRev: 0, warnings,
    };
  }
  const cand = await listPackageDirs(h);
  for (const c of cand) {
    try {
      const entry = await readPackageFromDir(c.dir);
      packages.push(entry);
    } catch (e) {
      unavailable.push({
        dir: c.dir,
        packageId: c.packageIdHint ?? null,
        version: c.versionHint ?? null,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  const ptrInfo = await readPointers(h);
  warnings.push(...ptrInfo.warnings);
  const pointers = ptrInfo.pointers ?? {};
  if (!ptrInfo.present) {
    /* no pointer file (e.g. packages placed by hand): the highest version of each scope is current */
    const best = new Map();
    for (const p of packages) {
      const cur = best.get(p.scope);
      if (!cur || p.version > cur.version) best.set(p.scope, p);
    }
    for (const p of packages) p.active = best.get(p.scope) === p;
  } else {
    for (const p of packages) p.active = pickActive(p, pointers, true);
  }
  if (ptrInfo.present) {
    for (const [scope, ptr] of Object.entries(pointers)) {
      const found = packages.some((p) => p.packageId === ptr.packageId && Number(p.version) === Number(ptr.version));
      if (!found) warnings.push({ code: 'pointer-missing', scope, message: `current pointer ${ptr.packageId}@${ptr.version} is not installed` });
    }
  }
  packages.sort((a, b) => (SCOPE_RANK[a.scope] ?? 9) - (SCOPE_RANK[b.scope] ?? 9) || cmpStr(a.packageId, b.packageId) || b.version - a.version);
  return {
    schema: LOAD_SCHEMA,
    home: h,
    packages,
    unavailable,
    pointers,
    revocationLedgerRev: ledger.revocationLedgerRev,
    warnings,
    ledger,
  };
}

/* ── revocation ledger ───────────────────────────────────────────────────── */

const emptyLedger = () => ({ schema: REVOCATION_SCHEMA, revocationLedgerRev: 0, sources: {}, history: [] });

/**
 * Load the global revocation ledger. Missing file → empty ledger at rev 0. A corrupt ledger throws
 * `revocation-ledger-invalid`; callers that must stay available catch it and fail closed.
 * @param {{ home?: string, root?: string }} [options]
 */
export async function loadRevocationLedger({ home, root } = {}) {
  const h = resolveExperienceHome({ home, root });
  const file = join(h, 'revocation-ledger.json');
  let raw;
  try { raw = await readJson(file); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return emptyLedger();
    throw new AutoEditError('revocation-ledger-invalid', `revocation ledger is unreadable: ${e instanceof Error ? e.message : String(e)}`, { where: file, exitCode: 1 });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AutoEditError('revocation-ledger-invalid', 'revocation ledger is not an object', { where: file, exitCode: 1 });
  const rev = raw.revocationLedgerRev ?? 0;
  if (!Number.isInteger(rev) || rev < 0) throw new AutoEditError('revocation-ledger-invalid', 'revocationLedgerRev must be a non-negative integer', { where: file, actual: rev, exitCode: 1 });
  const sources = raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : {};
  const history = Array.isArray(raw.history) ? raw.history : [];
  return { schema: REVOCATION_SCHEMA, revocationLedgerRev: rev, sources, history };
}

async function saveRevocationLedger(home, ledger) {
  await writeJsonAtomic(join(home, 'revocation-ledger.json'), {
    schema: REVOCATION_SCHEMA,
    revocationLedgerRev: ledger.revocationLedgerRev,
    sources: ledger.sources,
    history: ledger.history,
  });
}

/**
 * Advance the global monotonic `revocationLedgerRev`. `to` defaults to current + `by` (1). Regressions are rejected
 * with `revocation-regression`; `to === current` is a no-op.
 * @param {{ home?: string, root?: string, to?: number, by?: number, now?: number, reason?: string }} [options]
 */
export async function advanceRevocationLedger({ home, root, to, by = 1, now, reason = '' } = {}) {
  const h = resolveExperienceHome({ home, root });
  const ledger = await loadRevocationLedger({ home: h });
  const target = to ?? ledger.revocationLedgerRev + by;
  if (!Number.isInteger(target) || target < 0) throw new AutoEditError('invalid-argument', 'revocationLedgerRev target must be a non-negative integer', { exitCode: 2, actual: target });
  if (target < ledger.revocationLedgerRev) {
    throw new AutoEditError('revocation-regression', `revocationLedgerRev cannot go back from ${ledger.revocationLedgerRev} to ${target}`, { expected: ledger.revocationLedgerRev, actual: target, exitCode: 2 });
  }
  if (target === ledger.revocationLedgerRev) return ledger;
  ledger.revocationLedgerRev = target;
  ledger.history.push({ at: isoNow(now), rev: target, action: 'advance', ...(reason ? { reason } : {}) });
  await saveRevocationLedger(h, ledger);
  return ledger;
}

/** Revoked (revoking or revoked) source ids: global ledger union package-local revocation list. */
export function revokedSourcesOf(ledger, manifest = null) {
  const out = new Set();
  const sources = ledger?.sources;
  if (sources && typeof sources === 'object') {
    for (const [id, entry] of Object.entries(sources)) {
      const state = /** @type {any} */ (entry)?.state;
      if (state === 'revoking' || state === 'revoked') out.add(id);
      else if (state == null) out.add(id);
    }
  }
  for (const id of localRevokedOf(manifest).sources) out.add(id);
  return out;
}

/** Whether one source is revoked globally or by the package-local revocation list. */
export function isRevokedSource(sourceId, { ledger, manifest = null } = {}) {
  if (revokedSourcesOf(ledger, null).has(sourceId)) return true;
  return manifest ? localRevokedOf(manifest).sources.includes(sourceId) : false;
}

/** Filter records whose source references are all unrevoked (union of global ledger and package-local list). */
export function filterRevoked({ items = [], ledger, manifest = null, refsOf = sourceRefsOf } = {}) {
  const revoked = revokedSourcesOf(ledger, manifest);
  return items.filter((item) => !refsOf(item).some((ref) => revoked.has(ref)));
}

/** Unified source authorization + expiry + revocation check for one source record. */
function sourceUsable(source, { nowMs, revoked }) {
  if (!source) return { ok: true, reason: null };
  if (revoked.has(source.sourceId)) return { ok: false, reason: 'revoked' };
  if (source.expiresAt != null) {
    const t = Date.parse(String(source.expiresAt));
    if (Number.isFinite(t) && t <= nowMs) return { ok: false, reason: 'expired' };
  }
  const auth = source.authorization ?? source.scopes ?? null;
  if (auth && typeof auth === 'object') {
    if (auth.display === false) return { ok: false, reason: 'display-not-authorized' };
    if (auth.derivation === false) return { ok: false, reason: 'derivation-not-authorized' };
  }
  if (source.authorized === false) return { ok: false, reason: 'display-not-authorized' };
  return { ok: true, reason: null };
}

/* ── package install ─────────────────────────────────────────────────────── */

function addRevocation(manifest, sourceId) {
  const raw = manifest.revocations ?? manifest.revoked ?? null;
  if (Array.isArray(raw)) {
    if (!raw.some((r) => r === sourceId || (r && typeof r === 'object' && r.sourceId === sourceId))) raw.push(sourceId);
  } else if (raw && typeof raw === 'object') {
    const list = asArray(raw.sources).map((r) => (typeof r === 'string' ? r : r?.sourceId)).filter(Boolean);
    if (!list.includes(sourceId)) list.push(sourceId);
    manifest.revocations = { ...raw, sources: list };
    delete manifest.revoked;
  } else {
    manifest.revocations = [sourceId];
  }
}

async function copyPackageToHome({ home, packageData, now }) {
  const { packageId, version, scope, manifest, cards, cases, sources } = packageData;
  const cardsText = toJsonl(cards);
  const casesText = toJsonl(cases);
  const writtenManifest = {
    ...manifest,
    schema: PACKAGE_SCHEMA,
    packageId,
    version,
    scope,
    sources,
    revocationLedgerRev: manifestRevocationVersion(manifest),
    contents: {
      cards: { path: 'cards.jsonl', sha256: sha256Bytes(Buffer.from(cardsText, 'utf8')), count: cards.length },
      cases: { path: 'cases.jsonl', sha256: sha256Bytes(Buffer.from(casesText, 'utf8')), count: cases.length },
    },
  };
  delete writtenManifest.cards;
  delete writtenManifest.cases;
  delete writtenManifest.revoked;
  const checked = validatePackageData({
    manifest: writtenManifest, cards, cases, sources,
    fileDigests: { cards: writtenManifest.contents.cards.sha256, cases: writtenManifest.contents.cases.sha256 },
  });
  if (!checked.ok) throw new AutoEditError('package-invalid', `invalid package: ${checked.errors.join('; ')}`, { exitCode: 2, data: { errors: checked.errors } });

  const dirs = dirOf(home);
  const target = join(dirs.packages, packageId, String(version));
  const tmp = join(dirs.packages, packageId, `.tmp-${process.pid}-${shortId(`${packageId}@${version}@${now ?? Date.now()}@${Math.random()}`, 10)}`);
  await mkdir(tmp, { recursive: true });
  try {
    await writeJsonAtomic(join(tmp, 'manifest.json'), writtenManifest);
    await writeAtomic(join(tmp, 'cards.jsonl'), cardsText);
    await writeAtomic(join(tmp, 'cases.jsonl'), casesText);
    await rm(target, { recursive: true, force: true });
    await mkdir(dirname(target), { recursive: true });
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  const files = { 'manifest.json': writtenManifest, 'cards.jsonl': cardsText, 'cases.jsonl': casesText };
  await updatePointer({ home, scope, packageId, version, now });
  return { target, manifest: writtenManifest, files };
}

async function updatePointer({ home, scope, packageId, version, now }) {
  const ptrInfo = await readPointers(home);
  const pointers = ptrInfo.pointers && typeof ptrInfo.pointers === 'object' ? { ...ptrInfo.pointers } : {};
  pointers[scope] = { packageId, version };
  await writeJsonAtomic(join(home, 'current.json'), { schema: CURRENT_SCHEMA, pointers, updatedAt: isoNow(now) });
}

/**
 * Validate and install a local case package, then atomically move the scope's current pointer.
 * `dir` is a package directory holding manifest.json + cards.jsonl + cases.jsonl; alternatively pass `manifest`
 * inline with `cards` and `cases` arrays. Invalid packages throw (`package-invalid`) and leave the pointer unchanged;
 * a package whose `revocationLedgerRev` is below the global ledger throws `revocation-regression`.
 * @param {{ home?: string, root?: string, dir?: string, manifest?: any, cards?: any[], cases?: any[], now?: number }} [options]
 */
export async function installPackage({ home, root, dir, manifest: manifestInput, cards: cardsInput, cases: casesInput, now } = {}) {
  const h = resolveExperienceHome({ home, root });
  let pkgData;
  if (dir) {
    const abs = resolve(String(dir));
    let loaded;
    try { loaded = await readPackageFromDir(abs); }
    catch (e) {
      if (e instanceof AutoEditError && e.code === 'path-denied') throw e;
      throw new AutoEditError('package-invalid', e instanceof Error ? e.message : String(e), { where: abs, exitCode: 2 });
    }
    pkgData = {
      packageId: loaded.packageId, version: loaded.version, scope: loaded.scope,
      manifest: loaded.manifest, cards: loaded.cards, cases: loaded.cases, sources: loaded.sources,
    };
  } else {
    const base = manifestInput && typeof manifestInput === 'object' ? manifestInput : null;
    if (!base) throw new AutoEditError('invalid-argument', 'installPackage needs dir or manifest', { exitCode: 2 });
    const manifest = base.manifest && typeof base.manifest === 'object' ? { ...base.manifest } : { ...base };
    const cards = asArray(cardsInput ?? manifest.cards ?? base.cards);
    const cases = asArray(casesInput ?? manifest.cases ?? base.cases);
    delete manifest.cards;
    delete manifest.cases;
    const sources = asArray(manifest.sources ?? base.sources);
    if (!manifest.packageId && manifest.id) manifest.packageId = manifest.id;
    if (manifest.version == null) manifest.version = 1;
    if (!manifest.scope) manifest.scope = 'public';
    if (manifest.revocationLedgerRev == null) manifest.revocationLedgerRev = manifestRevocationVersion(manifest);
    const pathErrors = manifestPathErrors(manifest);
    if (pathErrors.length) throw new AutoEditError('package-invalid', `invalid package: ${pathErrors.join('; ')}`, { exitCode: 2, data: { errors: pathErrors } });
    /* If the caller supplied content digests inline, they must match the supplied cards/cases. */
    if (manifest.contents && typeof manifest.contents === 'object' && !Array.isArray(manifest.contents)) {
      for (const key of ['cards', 'cases']) {
        const entry = manifest.contents[key];
        if (entry == null) continue;
        const want = normalizeDigest(typeof entry === 'string' ? entry : (entry.sha256 ?? entry.hash ?? entry.contentHash ?? entry.digest));
        const text = toJsonl(key === 'cards' ? cards : cases);
        const actual = sha256Bytes(Buffer.from(text, 'utf8'));
        const count = key === 'cards' ? cards.length : cases.length;
        if (!want) throw new AutoEditError('package-invalid', `invalid package: invalid-content-digest:${key}`, { exitCode: 2 });
        if (want !== actual) throw new AutoEditError('package-invalid', `invalid package: digest-mismatch:${key}`, { exitCode: 2 });
        if (entry && typeof entry === 'object' && Number.isInteger(entry.count) && entry.count !== count) {
          throw new AutoEditError('package-invalid', `invalid package: count-mismatch:${key}`, { exitCode: 2 });
        }
      }
    }
    const checked = validatePackageData({ manifest: { ...manifest, contents: { cards: { sha256: sha256Bytes(Buffer.from(toJsonl(cards), 'utf8')) }, cases: { sha256: sha256Bytes(Buffer.from(toJsonl(cases), 'utf8')) } } }, cards, cases, sources });
    /* refs and shapes validated before content digests are stamped below */
    const shapeErrors = checked.errors.filter((e) => !e.startsWith('digest-mismatch') && !e.startsWith('missing-content-digest'));
    if (shapeErrors.length) throw new AutoEditError('package-invalid', `invalid package: ${shapeErrors.join('; ')}`, { exitCode: 2, data: { errors: shapeErrors } });
    pkgData = { packageId: manifest.packageId, version: manifest.version, scope: manifest.scope, manifest, cards, cases, sources };
  }
  const ledger = await loadRevocationLedger({ home: h });
  const pkgRev = manifestRevocationVersion(pkgData.manifest);
  if (pkgRev < ledger.revocationLedgerRev) {
    throw new AutoEditError('revocation-regression', `package ${pkgData.packageId}@${pkgData.version} was built at revocation ledger ${pkgRev}, below the global ${ledger.revocationLedgerRev}`, { expected: ledger.revocationLedgerRev, actual: pkgRev, exitCode: 2 });
  }
  const { target, manifest } = await copyPackageToHome({ home: h, packageData: pkgData, now });
  const warnings = [];
  try { await cascadeIndex({ home: h, now }); }
  catch (e) { warnings.push({ code: 'index-rebuild-failed', message: e instanceof Error ? e.message : String(e) }); }
  return {
    schema: INSTALL_SCHEMA,
    packageId: pkgData.packageId,
    version: pkgData.version,
    scope: pkgData.scope,
    dir: target,
    contents: manifest.contents,
    revocationLedgerRev: ledger.revocationLedgerRev,
    active: true,
    warnings,
  };
}

/* ── reference tables and indexes ────────────────────────────────────────── */

function buildRefsFromPackages(packages, now) {
  /** @type {Record<string, { caseIds: string[], cardIds: string[] }>} */
  const sources = {};
  /** @type {Record<string, { cardIds: string[] }>} */
  const cases = {};
  const touchSource = (id) => {
    if (!sources[id]) sources[id] = { caseIds: [], cardIds: [] };
    return sources[id];
  };
  const touchCase = (id) => {
    if (!cases[id]) cases[id] = { cardIds: [] };
    return cases[id];
  };
  for (const pkg of packages) {
    for (const c of pkg.cases ?? []) {
      if (!c || typeof c.caseId !== 'string') continue;
      touchCase(c.caseId);
      for (const ref of sourceRefsOf(c)) touchSource(ref).caseIds.push(c.caseId);
    }
    for (const card of pkg.cards ?? []) {
      if (!card || typeof card.cardId !== 'string') continue;
      for (const ref of sourceRefsOf(card)) touchSource(ref).cardIds.push(card.cardId);
      for (const id of asArray(card.supportCaseIds ?? card.caseIds)) {
        touchCase(String(id)).cardIds.push(card.cardId);
        for (const ref of sourceRefsOf(card)) touchSource(ref).cardIds.push(card.cardId);
      }
      for (const id of asArray(card.counterCaseIds)) {
        touchCase(String(id)).cardIds.push(card.cardId);
        for (const ref of sourceRefsOf(card)) touchSource(ref).cardIds.push(card.cardId);
      }
    }
  }
  for (const v of Object.values(sources)) { v.caseIds = uniq(v.caseIds).sort(cmpStr); v.cardIds = uniq(v.cardIds).sort(cmpStr); }
  for (const v of Object.values(cases)) v.cardIds = uniq(v.cardIds).sort(cmpStr);
  return { schema: REFS_SCHEMA, generatedAt: isoNow(now), sources, cases };
}

/**
 * Rebuild `home/index/refs.json` (source -> caseIds -> cardIds) from installed packages.
 * @param {{ home?: string, root?: string, packages?: any[], now?: number }} [options]
 */
export async function cascadeIndex({ home, root, packages, now } = {}) {
  const h = resolveExperienceHome({ home, root });
  let list = packages;
  if (!list) {
    const loaded = await loadPackages({ home: h });
    list = loaded.packages;
  }
  const index = buildRefsFromPackages(list, now);
  await writeJsonAtomic(join(h, 'index', 'refs.json'), index);
  return index;
}

/* ── two-phase revocation and cascade cleanup ────────────────────────────── */

async function walkFiles(dir) {
  /** @type {string[]} */
  const out = [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walkFiles(p));
    else if (e.isFile()) out.push(p);
    /* symbolic links are neither followed nor removed */
  }
  return out;
}

function jsonMentionsSource(value, sourceId) {
  if (typeof value === 'string') return value === sourceId;
  if (Array.isArray(value)) return value.some((v) => jsonMentionsSource(v, sourceId));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === sourceId) return true;
      if (jsonMentionsSource(v, sourceId)) return true;
    }
  }
  return false;
}

function textMentionsSource(text, sourceId) {
  if (!text.includes(sourceId)) return false;
  try { return jsonMentionsSource(JSON.parse(text), sourceId); } catch { /* try JSONL */ }
  let sawLine = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    sawLine = true;
    try { if (jsonMentionsSource(JSON.parse(t), sourceId)) return true; } catch { /* raw fallback below */ }
  }
  if (!sawLine) return false;
  const quoted = `"${sourceId}"`;
  return text.includes(quoted) || text.split(/[\s,;:]+/).includes(sourceId);
}

function caseDropsForSource(c, sourceId) {
  return sourceRefsOf(c).includes(sourceId);
}

function cardDropsForSource(card, sourceId, removedCaseIds) {
  if (sourceRefsOf(card).includes(sourceId)) return true;
  for (const id of asArray(card.supportCaseIds ?? card.caseIds)) if (removedCaseIds.has(String(id))) return true;
  for (const id of asArray(card.counterCaseIds)) if (removedCaseIds.has(String(id))) return true;
  return false;
}

function rewriteJsonl(text, predicate, onDrop) {
  const lines = String(text ?? '').split(/\r?\n/);
  const kept = [];
  let dropped = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { kept.push(line); continue; }
    if (predicate(obj)) { dropped++; onDrop?.(obj); continue; }
    kept.push(JSON.stringify(obj));
  }
  return { text: kept.length ? `${kept.join('\n')}\n` : '', dropped };
}

async function sanitizePackageDir(dir, { sourceId, ledgerRev, now }) {
  const manifestPath = join(dir, 'manifest.json');
  let manifest;
  try { manifest = await readJson(manifestPath); } catch { return { corrupt: true, touched: false, removedCases: 0, removedCards: 0, removedCaseIds: [], removedCardIds: [] }; }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { corrupt: true, touched: false, removedCases: 0, removedCards: 0, removedCaseIds: [], removedCardIds: [] };
  const cardsEntry = contentEntry(manifest, 'cards');
  const casesEntry = contentEntry(manifest, 'cases');
  const cardsRel = cardsEntry?.path ?? 'cards.jsonl';
  const casesRel = casesEntry?.path ?? 'cases.jsonl';
  const cardsPath = await resolveManifestPath(dir, cardsRel, { allowMissing: true, where: 'contents.cards' });
  const casesPath = await resolveManifestPath(dir, casesRel, { allowMissing: true, where: 'contents.cases' });
  let cardsText = null;
  let casesText = null;
  try { cardsText = await readFile(cardsPath, 'utf8'); } catch { /* missing: leave to validation */ }
  try { casesText = await readFile(casesPath, 'utf8'); } catch { /* missing */ }

  const removedCaseIds = [];
  const removedCardIds = [];
  let casesOut = casesText;
  let cardsOut = cardsText;
  let casesChanged = false;
  let cardsChanged = false;

  if (casesText != null) {
    let rawDroppedUnparsed = 0;
    const lines = casesText.split(/\r?\n/);
    const kept = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch {
        if (line.includes(`"${sourceId}"`) || line.includes(`"sourceId":"${sourceId}"`)) { rawDroppedUnparsed++; continue; }
        kept.push(line); continue;
      }
      if (caseDropsForSource(obj, sourceId)) { removedCaseIds.push(obj.caseId); continue; }
      kept.push(JSON.stringify(obj));
    }
    if (removedCaseIds.length || rawDroppedUnparsed) {
      casesOut = kept.length ? `${kept.join('\n')}\n` : '';
      casesChanged = true;
    }
  }
  const removedCaseSet = new Set(removedCaseIds.map(String));

  if (cardsText != null) {
    let rawDroppedUnparsed = 0;
    const lines = cardsText.split(/\r?\n/);
    const kept = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch {
        if (line.includes(`"${sourceId}"`)) { rawDroppedUnparsed++; continue; }
        kept.push(line); continue;
      }
      if (cardDropsForSource(obj, sourceId, removedCaseSet)) { removedCardIds.push(obj.cardId); continue; }
      kept.push(JSON.stringify(obj));
    }
    if (removedCardIds.length || rawDroppedUnparsed) {
      cardsOut = kept.length ? `${kept.join('\n')}\n` : '';
      cardsChanged = true;
    }
  }

  let sourcesChanged = false;
  let sourcesText = null;
  const sourcesEntry = manifest.contents?.sources;
  const sourcesRel = typeof sourcesEntry === 'string' ? 'sources.jsonl' : (sourcesEntry?.path ?? 'sources.jsonl');
  const sourcesPath = await resolveManifestPath(dir, sourcesRel, { allowMissing: true, where: 'contents.sources' });
  try {
    sourcesText = await readFile(sourcesPath, 'utf8');
    const filtered = rewriteJsonl(sourcesText, (s) => s && s.sourceId === sourceId);
    if (filtered.dropped) { sourcesText = filtered.text; sourcesChanged = true; }
  } catch { /* no sources file */ }

  const manifestSourcesBefore = Array.isArray(manifest.sources) ? manifest.sources : null;
  const manifestSourcesAfter = manifestSourcesBefore ? manifestSourcesBefore.filter((s) => !(s && s.sourceId === sourceId)) : null;
  const sourcesListChanged = Boolean(manifestSourcesBefore && manifestSourcesAfter && manifestSourcesAfter.length !== manifestSourcesBefore.length);
  const revocationsChanged = !localRevokedOf(manifest).sources.includes(sourceId);
  const revNeedsBump = !(manifestRevocationVersion(manifest) >= ledgerRev);

  if (!casesChanged && !cardsChanged && !sourcesChanged && !sourcesListChanged && !revocationsChanged && !revNeedsBump) {
    return { corrupt: false, touched: false, removedCases: 0, removedCards: 0, removedCaseIds, removedCardIds };
  }

  const nextManifest = { ...manifest };
  nextManifest.contents = { ...(manifest.contents ?? {}) };
  if (casesChanged && casesOut != null) {
    await writeAtomic(casesPath, casesOut);
    nextManifest.contents.cases = { ...(typeof casesEntry === 'object' && casesEntry ? casesEntry : {}), path: casesRel, sha256: sha256Bytes(Buffer.from(casesOut, 'utf8')), count: casesOut ? casesOut.split(/\r?\n/).filter((l) => l.trim()).length : 0 };
  }
  if (cardsChanged && cardsOut != null) {
    await writeAtomic(cardsPath, cardsOut);
    nextManifest.contents.cards = { ...(typeof cardsEntry === 'object' && cardsEntry ? cardsEntry : {}), path: cardsRel, sha256: sha256Bytes(Buffer.from(cardsOut, 'utf8')), count: cardsOut ? cardsOut.split(/\r?\n/).filter((l) => l.trim()).length : 0 };
  }
  if (sourcesChanged && sourcesText != null) {
    await writeAtomic(sourcesPath, sourcesText);
    nextManifest.contents.sources = { ...(typeof sourcesEntry === 'object' && sourcesEntry ? sourcesEntry : {}), path: sourcesRel, sha256: sha256Bytes(Buffer.from(sourcesText, 'utf8')) };
  }
  if (manifestSourcesAfter) nextManifest.sources = manifestSourcesAfter;
  addRevocation(nextManifest, sourceId);
  if (revNeedsBump) nextManifest.revocationLedgerRev = ledgerRev;
  nextManifest.sanitizedAt = isoNow(now);
  delete nextManifest.revoked;
  await writeJsonAtomic(manifestPath, nextManifest);
  return { corrupt: false, touched: true, removedCases: removedCaseIds.length, removedCards: removedCardIds.length, removedCaseIds, removedCardIds };
}

async function findRemainingReferences(home, sourceId) {
  const dirs = dirOf(home);
  /** @type {string[]} */
  const remaining = [];
  for (const root of [dirs.cache, dirs.derived, dirs.index]) {
    for (const file of await walkFiles(root)) {
      let text;
      try { text = await readFile(file, 'utf8'); } catch { continue; }
      if (textMentionsSource(text, sourceId)) remaining.push(file);
    }
  }
  for (const c of await listPackageDirs(home)) {
    let manifest;
    try { manifest = await readJson(join(c.dir, 'manifest.json')); } catch { continue; }
    if (Array.isArray(manifest?.sources)) {
      if (manifest.sources.some((s) => s && s.sourceId === sourceId)) remaining.push(`${c.dir}/manifest.json#sources`);
    }
    for (const key of ['cards', 'cases']) {
      const entry = contentEntry(manifest, key);
      const rel = entry?.path ?? `${key}.jsonl`;
      let text;
      try {
        const abs = await resolveManifestPath(c.dir, rel, { allowMissing: false, where: `contents.${key}` });
        text = await readFile(abs, 'utf8');
      } catch { continue; }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (sourceRefsOf(obj).includes(sourceId)) remaining.push(`${c.dir}/${rel}#${obj.caseId ?? obj.cardId ?? '?'}`);
        } catch {
          if (line.includes(`"sourceId":"${sourceId}"`) || line.includes(`"${sourceId}"`)) remaining.push(`${c.dir}/${rel}#unparsed`);
        }
      }
    }
    const sourcesEntry = manifest?.contents?.sources;
    const sourcesRel = typeof sourcesEntry === 'string' ? 'sources.jsonl' : (sourcesEntry?.path ?? 'sources.jsonl');
    let sourceText = null;
    try {
      const abs = await resolveManifestPath(c.dir, sourcesRel, { allowMissing: false, where: 'contents.sources' });
      sourceText = await readFile(abs, 'utf8');
    } catch { /* none or denied */ }
    if (sourceText && sourceText.split(/\r?\n/).some((l) => l.includes(sourceId))) remaining.push(`${c.dir}/${sourcesRel}`);
  }
  return uniq(remaining);
}

async function cleanupRevocation({ home, sourceId, ledgerRev, now }) {
  const dirs = dirOf(home);
  const at = isoNow(now);
  const summary = {
    cacheFilesRemoved: [], derivedFilesRemoved: [], packagesCleaned: [],
    casesRemoved: 0, cardsRemoved: 0, removedCaseIds: [], removedCardIds: [],
  };
  const removedCaseIds = [];
  const removedCardIds = [];
  try {
    /* 1. caches, derived stores and index entries that mention the source */
    for (const [label, root, bucket] of /** @type {[string, string, string[]][]} */ ([['cache', dirs.cache, summary.cacheFilesRemoved], ['derived', dirs.derived, summary.derivedFilesRemoved], ['index', dirs.index, summary.cacheFilesRemoved]])) {
      for (const file of await walkFiles(root)) {
        if (label === 'index' && file === dirs.refs) continue;
        let text;
        try { text = await readFile(file, 'utf8'); } catch { continue; }
        if (textMentionsSource(text, sourceId)) {
          await unlink(file).catch(() => {});
          bucket.push(file.slice(dirs.home.length + 1).replace(/\\/g, '/'));
        }
      }
    }
    /* 2. cascade through managed package copies, keeping manifests valid */
    for (const c of await listPackageDirs(home)) {
      const res = await sanitizePackageDir(c.dir, { sourceId, ledgerRev, now: at });
      if (res.touched) {
        summary.packagesCleaned.push(c.dir.slice(dirs.home.length + 1).replace(/\\/g, '/'));
        summary.casesRemoved += res.removedCases;
        summary.cardsRemoved += res.removedCards;
        removedCaseIds.push(...res.removedCaseIds);
        removedCardIds.push(...res.removedCardIds);
      }
    }
    summary.removedCaseIds = uniq(removedCaseIds).sort(cmpStr);
    summary.removedCardIds = uniq(removedCardIds).sort(cmpStr);
    /* 3. rebuild the reference table from what remains */
    const loaded = await loadPackages({ home });
    await writeJsonAtomic(dirs.refs, buildRefsFromPackages(loaded.packages, now));
    /* 4. verify nothing managed still references the source */
    const remaining = await findRemainingReferences(home, sourceId);
    if (remaining.length) return { verified: false, error: `references-remain: ${remaining.length}`, remaining, summary };
    return { verified: true, error: null, remaining: [], summary };
  } catch (e) {
    return { verified: false, error: e instanceof Error ? e.message : String(e), remaining: [], summary };
  }
}

/**
 * Two-phase source revocation. Phase 1 writes `revoking` and bumps `revocationLedgerRev`; the source is excluded from
 * retrieval, show and delivered feedback immediately. Phase 2 cascades through caches, derived stores, reference
 * tables and managed package copies; only after verification is it marked `revoked`. `interruptCleanup` stops after
 * phase 1 (the entry stays `revoking`; `resumeRevocations` restarts cleanup). Never touches user source files outside
 * the experience home.
 * @param {{ home?: string, root?: string, sourceId: string, reason?: string, now?: number, interruptCleanup?: boolean }} options
 */
export async function revokeSource({ home, root, sourceId, reason = '', now, interruptCleanup = false } = /** @type {any} */ ({})) {
  if (typeof sourceId !== 'string' || !sourceId) throw new AutoEditError('invalid-argument', 'sourceId is required', { where: 'sourceId', exitCode: 2 });
  const h = resolveExperienceHome({ home, root });
  const ledger = await loadRevocationLedger({ home: h });
  const at = isoNow(now);
  let entry = ledger.sources[sourceId];
  if (entry && entry.state === 'revoked') {
    return { schema: REVOCATION_SCHEMA, sourceId, state: 'revoked', revocationLedgerRev: ledger.revocationLedgerRev, replayed: true };
  }
  if (!entry) {
    ledger.revocationLedgerRev += 1;
    entry = { sourceId, state: 'revoking', reason: reason ?? '', requestedAt: at, updatedAt: at, rev: ledger.revocationLedgerRev };
    ledger.sources[sourceId] = entry;
    ledger.history.push({ at, rev: ledger.revocationLedgerRev, action: 'revoking', sourceId, reason: reason ?? '' });
    await saveRevocationLedger(h, ledger);
  }
  if (interruptCleanup) {
    return { schema: REVOCATION_SCHEMA, sourceId, state: 'revoking', revocationLedgerRev: ledger.revocationLedgerRev, interrupted: true };
  }
  return finishRevocation({ home: h, ledger, sourceId, entry, now: at });
}

async function finishRevocation({ home, ledger, sourceId, entry, now }) {
  const result = await cleanupRevocation({ home, sourceId, ledgerRev: ledger.revocationLedgerRev, now });
  entry.updatedAt = now;
  if (result.verified) {
    entry.state = 'revoked';
    entry.revokedAt = now;
    delete entry.cleanupError;
    entry.cascade = result.summary;
    entry.removedCaseIds = result.summary.removedCaseIds;
    entry.removedCardIds = result.summary.removedCardIds;
    ledger.history.push({ at: now, rev: ledger.revocationLedgerRev, action: 'revoked', sourceId });
  } else {
    entry.cleanupError = result.error;
    entry.cascade = result.summary;
    entry.removedCaseIds = uniq([...(entry.removedCaseIds ?? []), ...result.summary.removedCaseIds]);
    entry.removedCardIds = uniq([...(entry.removedCardIds ?? []), ...result.summary.removedCardIds]);
    ledger.history.push({ at: now, rev: ledger.revocationLedgerRev, action: 'cleanup-incomplete', sourceId, error: result.error });
  }
  await saveRevocationLedger(home, ledger);
  return {
    schema: REVOCATION_SCHEMA,
    sourceId,
    state: entry.state,
    revocationLedgerRev: ledger.revocationLedgerRev,
    cascade: result.summary,
    ...(result.error ? { error: result.error, retryable: true } : {}),
  };
}

/**
 * Restart cleanup for every entry left in `revoking` (e.g. after an interrupted cascade). Each verified entry moves
 * to `revoked`; failed cleanup stays `revoking` with `cleanupError`.
 * @param {{ home?: string, root?: string, now?: number }} [options]
 */
export async function resumeRevocations({ home, root, now } = {}) {
  const h = resolveExperienceHome({ home, root });
  const ledger = await loadRevocationLedger({ home: h });
  const resumed = [];
  const states = {};
  const errors = {};
  for (const [sourceId, entry] of Object.entries(ledger.sources)) {
    if (!entry || entry.state !== 'revoking') continue;
    const res = await finishRevocation({ home: h, ledger, sourceId, entry, now: isoNow(now) });
    resumed.push(sourceId);
    states[sourceId] = entry.state;
    if (res.error) errors[sourceId] = res.error;
  }
  return {
    schema: REVOCATION_SCHEMA,
    resumed,
    states,
    errors,
    revocationLedgerRev: ledger.revocationLedgerRev,
  };
}

/* ── retrieval context and filters ───────────────────────────────────────── */

function capabilityOk(source, revoked, nowMs) {
  return sourceUsable(source, { nowMs, revoked }).ok;
}

function buildContext({ loaded, ledger, nowMs, scopeFilter = null }) {
  const list = Array.isArray(loaded) ? loaded : (loaded?.packages ?? []);
  const ordered = list.slice().sort((a, b) => (SCOPE_RANK[a.scope] ?? 9) - (SCOPE_RANK[b.scope] ?? 9) || cmpStr(a.packageId, b.packageId) || Number(b.version) - Number(a.version));
  const active = ordered.filter((p) => p.active !== false);
  const globalRevoked = revokedSourcesOf(ledger, null);
  /** @type {Map<string, any>} */
  const globalSourceMap = new Map();
  for (const p of active) {
    for (const s of p.sources ?? []) if (s && typeof s.sourceId === 'string' && !globalSourceMap.has(s.sourceId)) globalSourceMap.set(s.sourceId, s);
  }
  const scopes = new Set();
  const entries = [];
  for (const pkg of active) {
    if (scopeFilter && !scopeFilter.has(pkg.scope)) continue;
    const manifest = pkg.manifest ?? {};
    if (pkg.expiresAt && Date.parse(String(pkg.expiresAt)) <= nowMs) continue;
    if (manifest.expiresAt && Date.parse(String(manifest.expiresAt)) <= nowMs) continue;
    scopes.add(pkg.scope);
    const localRaw = normalizeRevocations(manifest.revocations ?? manifest.revoked ?? null);
    const localRevoked = { sources: new Set(localRaw.sources), cards: new Set(localRaw.cards), cases: new Set(localRaw.cases) };
    const pkgSourceMap = new Map();
    for (const s of pkg.sources ?? []) if (s && typeof s.sourceId === 'string') pkgSourceMap.set(s.sourceId, s);
    const revoked = new Set([...globalRevoked, ...localRevoked.sources]);
    const sourceOk = (ref) => {
      if (revoked.has(ref)) return false;
      const s = pkgSourceMap.get(ref) ?? globalSourceMap.get(ref) ?? null;
      if (!s) return true;
      return capabilityOk(s, revoked, nowMs);
    };
    const caseById = new Map();
    for (const c of pkg.cases ?? []) if (c && typeof c.caseId === 'string') caseById.set(c.caseId, c);
    const caseUsable = (c) => {
      if (!c || localRevoked.cases.has(c.caseId)) return false;
      if (c.revoked === true) return false;
      return sourceRefsOf(c).every(sourceOk);
    };
    const cardUsable = (card) => {
      if (!card) return false;
      if (!CARD_STATES_PUBLISHED.has(String(card.state ?? '').toLowerCase())) return false;
      if (BAD_VALIDATION.has(String(card.validation ?? '').toLowerCase())) return false;
      if (card.revoked === true || localRevoked.cards.has(card.cardId)) return false;
      if (card.expiresAt && Date.parse(String(card.expiresAt)) <= nowMs) return false;
      return sourceRefsOf(card).every(sourceOk);
    };
    entries.push({ pkg, localRevoked, revoked, sourceOk, caseById, caseUsable, cardUsable });
  }
  return {
    entries,
    availableScopes: [...scopes].sort((a, b) => (SCOPE_RANK[a] ?? 9) - (SCOPE_RANK[b] ?? 9) || cmpStr(a, b)),
  };
}

function normalizeMaterials(query) {
  const raw = query.materials ?? query.availableMaterials ?? query.available?.materials ?? null;
  const avail = query.available && typeof query.available === 'object' ? query.available : null;
  const info = {
    ids: null, types: null, shotSizes: null, roles: null, hasAudio: null, provided: Boolean(raw || avail),
  };
  const idSet = new Set();
  const types = new Set(); const sizes = new Set(); const roles = new Set();
  let audio = false; let sawTypes = false; let sawAudio = false; let sawSizes = false; let sawRoles = false;
  for (const candidate of asArray(query.sourceIds ?? query.availableSourceIds)) idSet.add(String(candidate));
  if (Array.isArray(raw)) {
    for (const m of raw) {
      if (typeof m === 'string') { idSet.add(m); continue; }
      if (!m || typeof m !== 'object') continue;
      if (typeof m.sourceId === 'string') idSet.add(m.sourceId);
      if (typeof m.type === 'string') { types.add(m.type); sawTypes = true; }
      if (typeof m.sourceType === 'string') { types.add(m.sourceType); sawTypes = true; }
      if (typeof m.role === 'string') { roles.add(m.role); sawRoles = true; }
      if (typeof m.hasAudio === 'boolean') { sawAudio = true; if (m.hasAudio) audio = true; }
      for (const ss of asArray(m.shotSizes ?? m.shotSize)) if (typeof ss === 'string') { sizes.add(ss); sawSizes = true; }
    }
  } else if (raw && typeof raw === 'object') {
    for (const id of asArray(raw.sourceIds)) idSet.add(String(id));
    for (const t of asArray(raw.types ?? raw.sourceTypes)) { types.add(String(t)); sawTypes = true; }
    for (const ss of asArray(raw.shotSizes)) { sizes.add(String(ss)); sawSizes = true; }
    for (const r of asArray(raw.roles)) { roles.add(String(r)); sawRoles = true; }
    if (typeof raw.hasAudio === 'boolean') { sawAudio = true; audio = raw.hasAudio; }
  }
  if (avail) {
    for (const id of asArray(avail.sourceIds)) idSet.add(String(id));
    for (const t of asArray(avail.types ?? avail.sourceTypes)) { types.add(String(t)); sawTypes = true; }
    for (const ss of asArray(avail.shotSizes)) { sizes.add(String(ss)); sawSizes = true; }
    for (const r of asArray(avail.roles)) { roles.add(String(r)); sawRoles = true; }
    if (typeof avail.hasAudio === 'boolean') { sawAudio = true; audio = avail.hasAudio; }
  }
  if (idSet.size) info.ids = idSet;
  if (sawTypes) info.types = types;
  if (sawSizes) info.shotSizes = sizes;
  if (sawRoles) info.roles = roles;
  if (sawAudio) info.hasAudio = audio;
  return info;
}

function caseMaterialOk(c, info) {
  if (!info.ids) return true;
  const refs = sourceRefsOf(c);
  if (!refs.length) return true;
  return refs.some((r) => info.ids.has(r));
}

function cardRequirementsOk(card, info) {
  const req = card?.requirements ?? card?.applicability?.requires ?? null;
  if (!req || typeof req !== 'object' || Array.isArray(req)) return true;
  if (!info.provided && !info.ids) return false;
  const wantTypes = asArray(req.sourceTypes ?? req.types);
  if (wantTypes.length && (!info.types || !wantTypes.every((t) => info.types.has(String(t))))) return false;
  if (req.hasAudio === true && info.hasAudio !== true) return false;
  const wantSizes = asArray(req.shotSizes);
  if (wantSizes.length && (!info.shotSizes || !wantSizes.every((s) => info.shotSizes.has(String(s))))) return false;
  const wantRoles = asArray(req.roles);
  if (wantRoles.length && (!info.roles || !wantRoles.every((r) => info.roles.has(String(r))))) return false;
  return true;
}

/* ── query routes ────────────────────────────────────────────────────────── */

function normalizeQuery(query) {
  if (query == null) throw new AutoEditError('invalid-query', 'query is required (a text string or an object with text and/or structure)', { where: 'query', exitCode: 2 });
  if (typeof query === 'string') {
    const text = query.trim();
    if (!text) throw new AutoEditError('invalid-query', 'query text must not be empty', { where: 'query', exitCode: 2 });
    return { text, structure: null, scopes: null };
  }
  if (typeof query !== 'object' || Array.isArray(query)) throw new AutoEditError('invalid-query', 'query must be a string or object', { where: 'query', exitCode: 2 });
  const text = typeof query.text === 'string' ? query.text.trim() : (typeof query.question === 'string' ? query.question.trim() : '');
  const rawStructure = query.structure ?? (
    query.cutOffset != null || query.cutOffsetSec != null || query.sentenceEndToCutSec != null || query.shotSize != null || query.actionPhase != null ? query : null
  );
  let structure = null;
  if (rawStructure && typeof rawStructure === 'object') {
    structure = {};
    const co = rawStructure.cutOffset ?? rawStructure.cutOffsetSec ?? rawStructure.sentenceEndToCutSec ?? rawStructure.cutOffsetFromSentenceEndSec ?? rawStructure.audioVsPictureSec ?? null;
    const defaultTol = rawStructure.toleranceSec ?? rawStructure.tolerance ?? 0.05;
    if (typeof co === 'number') structure.cutOffset = { value: co, tolerance: defaultTol };
    else if (co && typeof co === 'object') {
      if (typeof co.value === 'number') structure.cutOffset = { value: co.value, tolerance: co.tolerance ?? defaultTol };
      else structure.cutOffset = { min: typeof co.min === 'number' ? co.min : -Infinity, max: typeof co.max === 'number' ? co.max : Infinity };
    }
    if (rawStructure.shotSize != null) structure.shotSize = rawStructure.shotSize;
    if (rawStructure.actionPhase != null) structure.actionPhase = rawStructure.actionPhase;
    if (!Object.keys(structure).length) structure = null;
  }
  if (!text && !structure) throw new AutoEditError('invalid-query', 'query needs text and/or structure criteria', { where: 'query', exitCode: 2 });
  const scopes = query.scopes ?? query.scope ?? null;
  const scopeList = scopes == null ? null : uniq(asArray(scopes).map(String));
  return {
    text, structure, scopes: scopeList && scopeList.length ? new Set(scopeList) : null,
    /* available-materials criteria feed normalizeMaterials() */
    materials: query.materials ?? query.availableMaterials,
    available: query.available,
    sourceIds: query.sourceIds,
    availableSourceIds: query.availableSourceIds,
  };
}

function caseStructureOf(c) {
  const st = c?.structure ?? {};
  const co = c?.cutOffset ?? {};
  const shots = c?.shots ?? {};
  const firstNum = (...vals) => { for (const v of vals) if (typeof v === 'number' && Number.isFinite(v)) return v; return null; };
  const before = shots.before ?? st.before ?? null;
  const after = shots.after ?? st.after ?? null;
  return {
    cutOffset: firstNum(
      st.cutOffsetSec, st.sentenceEndToCutSec, st.cutOffsetFromSentenceEndSec, st.audioVsPictureSec,
      co.cutOffsetSec, co.sentenceEndToCutSec, co.cutOffsetFromSentenceEndSec, co.audioVsPictureSec, co.audioMinusPictureSec,
      c?.cutOffsetSec, c?.sentenceEndToCutSec, c?.cutOffsetFromSentenceEndSec,
    ),
    shotSize: typeof st.shotSize === 'string' ? st.shotSize : (typeof shots.shotSize === 'string' ? shots.shotSize : (typeof c?.shotSize === 'string' ? c.shotSize : null)),
    beforeShotSize: before?.shotSize ?? before?.size ?? st.beforeShotSize ?? null,
    afterShotSize: after?.shotSize ?? after?.size ?? st.afterShotSize ?? null,
    actionPhase: typeof st.actionPhase === 'string' ? st.actionPhase : (typeof c?.actionPhase === 'string' ? c.actionPhase : null),
    beforeActionPhase: before?.actionPhase ?? st.beforeActionPhase ?? null,
    afterActionPhase: after?.actionPhase ?? st.afterActionPhase ?? null,
  };
}

const eqNorm = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

function structureMatchScore(doc, sq) {
  const cs = caseStructureOf(doc.case);
  const matchedFields = [];
  let score = 0;
  if (sq.cutOffset) {
    const v = cs.cutOffset;
    if (typeof v !== 'number') return null;
    const q = sq.cutOffset;
    if (q.min != null || q.max != null) {
      const lo = q.min ?? -Infinity;
      const hi = q.max ?? Infinity;
      if (!(v >= lo - 1e-9 && v <= hi + 1e-9)) return null;
      score += 2;
    } else {
      const tol = Number.isFinite(q.tolerance) ? Math.max(0, q.tolerance) : 0.05;
      const diff = Math.abs(v - q.value);
      if (diff > tol + 1e-9) return null;
      score += 1 + (tol > 0 ? Math.max(0, 1 - diff / tol) : 1);
    }
    matchedFields.push('case.structure.cutOffsetSec');
  }
  if (sq.shotSize != null) {
    const q = sq.shotSize;
    if (typeof q === 'string') {
      if (!(eqNorm(cs.shotSize, q) || eqNorm(cs.beforeShotSize, q) || eqNorm(cs.afterShotSize, q))) return null;
      matchedFields.push('case.structure.shotSize');
    } else if (q && typeof q === 'object') {
      let any = false;
      for (const pos of ['before', 'after']) {
        if (q[pos] == null) continue;
        const actual = pos === 'before' ? cs.beforeShotSize : cs.afterShotSize;
        if (!eqNorm(actual, q[pos])) return null;
        matchedFields.push(`case.shots.${pos}.shotSize`);
        any = true;
      }
      if (!any) return null;
    } else return null;
    score += 1;
  }
  if (sq.actionPhase != null) {
    const q = sq.actionPhase;
    if (typeof q === 'string') {
      if (!(eqNorm(cs.actionPhase, q) || eqNorm(cs.beforeActionPhase, q) || eqNorm(cs.afterActionPhase, q))) return null;
      matchedFields.push('case.structure.actionPhase');
    } else if (q && typeof q === 'object') {
      let any = false;
      for (const pos of ['before', 'after']) {
        if (q[pos] == null) continue;
        const actual = pos === 'before' ? cs.beforeActionPhase : cs.afterActionPhase;
        if (!eqNorm(actual, q[pos])) return null;
        matchedFields.push(`case.shots.${pos}.actionPhase`);
        any = true;
      }
      if (!any) return null;
    } else return null;
    score += 1;
  }
  return matchedFields.length ? { score, matchedFields } : null;
}

function textTerms(text) {
  const norm = String(text).toLowerCase();
  const terms = new Set();
  const tokens = norm.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const tok of tokens) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(tok)) {
      if (tok.length === 1) terms.add(tok);
      else {
        for (let i = 0; i < tok.length - 1; i++) terms.add(tok.slice(i, i + 2));
        if (tok.length <= 12) terms.add(tok);
      }
    } else if (tok.length >= 2 || /[0-9]/.test(tok)) {
      terms.add(tok);
    }
  }
  return [...terms];
}

function docTextFields(doc) {
  const { card, case: c } = doc;
  const fields = [];
  const push = (name, value, weight, timecodes = null) => {
    if (typeof value === 'string' && value.trim()) fields.push({ name, text: value, weight, timecodes });
  };
  push('card.question', card.question ?? card.editingQuestion, 3);
  push('card.title', card.title, 2);
  for (const [i, v] of asArray(card.conditions).entries()) push(`card.conditions[${i}]`, v, 2);
  for (const [i, v] of asArray(card.premises).entries()) push(`card.premises[${i}]`, v, 2);
  for (const [i, v] of asArray(card.options).entries()) {
    if (v && typeof v === 'object') push(`card.options[${i}]`, v.text ?? v.label ?? v.summary ?? '', 2);
    else push(`card.options[${i}]`, v, 2);
  }
  push('card.risk', card.risk, 1);
  for (const [i, v] of asArray(card.reviewQuestions).entries()) push(`card.reviewQuestions[${i}]`, v, 1);
  for (const [i, v] of asArray(card.counterexamples).entries()) push(`card.counterexamples[${i}]`, v, 1);
  for (const [i, v] of asArray(card.tags).entries()) push(`card.tags[${i}]`, v, 2);
  push('case.question', c.question ?? c.editingQuestion, 3);
  push('case.explanation', c.explanation, 1);
  push('case.title', c.title, 2);
  for (const [i, v] of asArray(c.lines ?? c.dialogue ?? c.utterances).entries()) {
    if (typeof v === 'string') { push(`case.dialogue[${i}]`, v, 2); continue; }
    if (v && typeof v === 'object') {
      const t = v.text ?? v.line ?? v.content ?? '';
      const tc = (v.start != null || v.end != null || v.from != null || v.to != null)
        ? { start: v.start ?? v.from ?? null, end: v.end ?? v.to ?? null } : null;
      push(`case.dialogue[${i}]`, typeof t === 'string' ? t : '', 2, tc);
    }
  }
  if (typeof c.foreground === 'string') push('case.foreground', c.foreground, 1);
  else if (c.foreground && typeof c.foreground === 'object') {
    for (const [k, v] of Object.entries(c.foreground)) if (typeof v === 'string') push(`case.foreground.${k}`, v, 1);
  }
  push('case.observedResults', typeof c.observedResults === 'string' ? c.observedResults : '', 1);
  push('case.basis', asArray(c.basis).filter((x) => typeof x === 'string').join(' '), 1);
  return fields;
}

function excerptOf(text, lf, hits) {
  let idx = -1;
  for (const h of hits) {
    const at = lf.indexOf(h);
    if (at >= 0 && (idx < 0 || at < idx)) idx = at;
  }
  if (idx < 0) return text.slice(0, 120);
  const start = Math.max(0, idx - 36);
  const end = Math.min(text.length, idx + 84);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function rankTextRoute(docs, text) {
  const terms = textTerms(text);
  if (!terms.length) return [];
  const scored = [];
  for (const doc of docs) {
    const fields = docTextFields(doc);
    let score = 0;
    const matchedFields = [];
    const timecodes = [];
    let best = null;
    for (const f of fields) {
      const lf = f.text.toLowerCase();
      const hits = terms.filter((t) => lf.includes(t));
      if (!hits.length) continue;
      score += f.weight * hits.length;
      if (!matchedFields.includes(f.name)) matchedFields.push(f.name);
      if (!best || f.weight > best.weight) best = { ...f, lf, hits };
      if (f.timecodes) timecodes.push({ field: f.name, ...f.timecodes });
    }
    if (!score || !best) continue;
    scored.push({
      doc, score, matchedFields,
      excerpt: excerptOf(best.text, best.lf, best.hits),
      ...(timecodes.length ? { timecodes } : {}),
    });
  }
  scored.sort((a, b) => b.score - a.score || cmpStr(a.doc.key, b.doc.key));
  return scored.slice(0, RRF_TOP).map((s, i) => ({
    doc: s.doc, rank: i + 1, matchedFields: s.matchedFields, excerpt: s.excerpt,
    ...(s.timecodes ? { timecodes: s.timecodes } : {}),
  }));
}

function rankStructureRoute(docs, sq) {
  const scored = [];
  for (const doc of docs) {
    const m = structureMatchScore(doc, sq);
    if (!m) continue;
    scored.push({ doc, score: m.score, matchedFields: m.matchedFields });
  }
  scored.sort((a, b) => b.score - a.score || cmpStr(a.doc.key, b.doc.key));
  return scored.slice(0, RRF_TOP).map((s, i) => ({
    doc: s.doc, rank: i + 1, matchedFields: s.matchedFields,
    excerpt: `${s.doc.case.caseId}${caseStructureOf(s.doc.case).cutOffset != null ? ` cutOffset=${caseStructureOf(s.doc.case).cutOffset}` : ''}`,
  }));
}

/* ── find and show ───────────────────────────────────────────────────────── */

function usablePackagesOf(loaded) {
  if (!loaded) return [];
  return Array.isArray(loaded) ? loaded : (loaded.packages ?? []);
}

function buildDocuments({ loaded, ledger, nowMs, query }) {
  const ctx = buildContext({ loaded, ledger, nowMs, scopeFilter: query.scopes });
  const materialInfo = normalizeMaterials(query);
  /** @type {Map<string, any>} */
  const docs = new Map();
  /** @type {Map<string, { c: any, entry: any }>} */
  const caseLookup = new Map();
  for (const entry of ctx.entries) {
    for (const c of entry.pkg.cases ?? []) {
      if (!c || typeof c.caseId !== 'string') continue;
      if (!caseLookup.has(c.caseId)) caseLookup.set(c.caseId, { c, entry });
    }
  }
  for (const entry of ctx.entries) {
    for (const card of entry.pkg.cards ?? []) {
      if (!entry.cardUsable(card)) continue;
      if (!cardRequirementsOk(card, materialInfo)) continue;
      const supportIds = asArray(card.supportCaseIds ?? card.caseIds);
      for (const caseId of supportIds) {
        const c = entry.caseById.get(caseId);
        if (!c || !entry.caseUsable(c)) continue;
        if (!caseMaterialOk(c, materialInfo)) continue;
        const cardVersion = card.version ?? 1;
        const canonicalCaseId = c.aliasOf ?? c.canonicalCaseId ?? c.canonicalId ?? c.caseId;
        const primarySource = typeof c.sourceId === 'string' ? c.sourceId : sourceRefsOf(c)[0] ?? null;
        const srcRec = primarySource ? entry.pkg.sources?.find?.((s) => s && s.sourceId === primarySource) ?? null : null;
        const fingerprint = c.sourceFingerprint ?? c.fingerprint ?? c.sourceHash ?? srcRec?.fingerprint ?? srcRec?.contentFingerprint ?? primarySource ?? '';
        const caseVersion = c.version ?? 1;
        const key = `${card.cardId}@${cardVersion}::${canonicalCaseId}@${fingerprint}@${caseVersion}`;
        if (docs.has(key)) continue;
        const counterCaseIds = asArray(card.counterCaseIds).filter((id) => {
          const hit = caseLookup.get(String(id));
          return Boolean(hit && hit.entry.caseUsable(hit.c));
        });
        docs.set(key, {
          key,
          card,
          case: c,
          package: { packageId: entry.pkg.packageId, version: entry.pkg.version, scope: entry.pkg.scope },
          counterCaseIds,
          sourceRefs: uniq([...sourceRefsOf(c), ...sourceRefsOf(card)]),
        });
      }
    }
  }
  return { docs: [...docs.values()], ctx, materialInfo };
}

/**
 * Find cases/cards for an editing question. Step 1 filters scope, source authorization/expiry/revocation and available
 * materials; step 2 runs text and/or structure routes (vector is skipped with a warning when absent); step 3 normalizes
 * aliases, dedupes per (card version, caseId, canonical source fingerprint, case version), keeps each route's best rank,
 * fuses with RRF (`1 / (60 + rank)`, top 20 per route) and tie-breaks by stable caseId.
 * @param {{ root?: string, home?: string, taskId?: string, query?: any, limit?: number, packages?: any, routes?: string[], now?: number }} [options]
 */
export async function findCases({ root, home, taskId, query, limit = 3, packages, routes = ROUTES, now } = /** @type {any} */ ({})) {
  if (!Number.isInteger(limit) || limit < 0) throw new AutoEditError('invalid-argument', 'limit must be a non-negative integer', { where: 'limit', actual: limit, exitCode: 2 });
  const q = normalizeQuery(query);
  const h = resolveExperienceHome({ home, root });
  const loaded = packages ?? await loadPackages({ home: h, root });
  const list = usablePackagesOf(loaded);
  const loadedResult = Array.isArray(loaded) ? { packages: loaded, unavailable: [], warnings: [] } : loaded;
  let ledger;
  if (loadedResult.ledger) ledger = loadedResult.ledger;
  else {
    try { ledger = await loadRevocationLedger({ home: h }); }
    catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        schema: EXPERIENCE_SCHEMA, results: [], availableScopes: [], total: 0, complete: false,
        warnings: [{ code: 'revocation-ledger-unavailable', message }],
      };
    }
  }
  const nowMs = now ?? Date.now();
  const warnings = [];
  for (const u of loadedResult.unavailable ?? []) {
    warnings.push({ code: 'package-unavailable', ...(u.packageId ? { packageId: u.packageId } : {}), ...(u.version ? { version: u.version } : {}), reason: u.reason ?? 'unavailable' });
  }
  for (const w of loadedResult.warnings ?? []) warnings.push(w);
  const wantedRoutes = asArray(routes).map(String);
  const unknownRoutes = wantedRoutes.filter((r) => !ROUTES.includes(r));
  for (const r of unknownRoutes) warnings.push({ code: 'route-unavailable', route: r, message: `${r} route is not available in this version` });

  const { docs, ctx } = buildDocuments({ loaded: list, ledger, nowMs, query: q });
  const availableRanges = (() => {
    const offsets = docs.map((d) => caseStructureOf(d.case).cutOffset).filter((v) => typeof v === 'number');
    return offsets.length ? { cutOffsetSec: { min: Math.min(...offsets), max: Math.max(...offsets) } } : null;
  })();

  const routeResults = [];
  if (wantedRoutes.includes('text') && q.text) routeResults.push({ route: 'text', ranked: rankTextRoute(docs, q.text) });
  if (wantedRoutes.includes('structure') && q.structure) routeResults.push({ route: 'structure', ranked: rankStructureRoute(docs, q.structure) });

  /** @type {Map<string, { doc: any, score: number, routes: any[] }>} */
  const fused = new Map();
  for (const { route, ranked } of routeResults) {
    const seenInRoute = new Set();
    for (const r of ranked) {
      const key = r.doc.key;
      if (seenInRoute.has(key)) continue; /* per-route best rank only */
      seenInRoute.add(key);
      let f = fused.get(key);
      if (!f) { f = { doc: r.doc, score: 0, routes: [] }; fused.set(key, f); }
      f.score += 1 / (RRF_K + r.rank);
      f.routes.push({
        route, rank: r.rank, matchedFields: r.matchedFields, excerpt: r.excerpt,
        ...(r.timecodes ? { timecodes: r.timecodes } : {}),
      });
    }
  }
  const ordered = [...fused.values()].sort((a, b) => (
    b.score - a.score
    || cmpStr(a.doc.case.caseId, b.doc.case.caseId)
    || cmpStr(a.doc.card.cardId, b.doc.card.cardId)
    || Number(a.doc.card.version ?? 1) - Number(b.doc.card.version ?? 1)
    || cmpStr(a.doc.key, b.doc.key)
  ));
  const results = ordered.slice(0, limit).map((f) => ({
    card: f.doc.card,
    case: f.doc.case,
    score: f.score,
    routes: f.routes,
    counterCaseIds: f.doc.counterCaseIds,
    sourceRefs: f.doc.sourceRefs,
  }));
  const complete = warnings.every((w) => w.code !== 'package-unavailable' && w.code !== 'revocation-ledger-unavailable' && w.code !== 'route-unavailable');
  return {
    schema: EXPERIENCE_SCHEMA,
    results,
    availableScopes: ctx.availableScopes,
    total: ordered.length,
    availableRanges,
    complete,
    warnings,
  };
}

/**
 * Show one published, still-usable card (highest version unless `version` is given). Revoked/retracted/expired cards
 * are never shown, even if an old package copy or cache still holds them.
 * @param {{ cardId: string, version?: number, home?: string, root?: string, now?: number, packages?: any }} options
 */
export async function showCard({ cardId, version, home, root, now, packages } = /** @type {any} */ ({})) {
  if (typeof cardId !== 'string' || !cardId) throw new AutoEditError('invalid-argument', 'cardId is required', { where: 'cardId', exitCode: 2 });
  const wantVersion = version == null ? null : Number(version);
  if (wantVersion != null && (!Number.isInteger(wantVersion) || wantVersion < 1)) {
    throw new AutoEditError('invalid-argument', 'version must be a positive integer', { where: 'version', actual: version, exitCode: 2 });
  }
  const h = resolveExperienceHome({ home, root });
  const loaded = packages ?? await loadPackages({ home: h, root });
  const list = usablePackagesOf(loaded);
  let ledger;
  if (!Array.isArray(loaded) && loaded?.ledger) ledger = loaded.ledger;
  else {
    try { ledger = await loadRevocationLedger({ home: h }); }
    catch (e) {
      throw new AutoEditError('card-missing', `card ${cardId} is unavailable: ${e instanceof Error ? e.message : String(e)}`, { exitCode: 2 });
    }
  }
  const nowMs = now ?? Date.now();
  const ctx = buildContext({ loaded: list, ledger, nowMs, scopeFilter: null });
  const matches = [];
  for (const entry of ctx.entries) {
    for (const card of entry.pkg.cards ?? []) {
      if (!card || card.cardId !== cardId) continue;
      if (wantVersion != null && Number(card.version ?? 1) !== wantVersion) continue;
      if (!entry.cardUsable(card)) continue;
      matches.push({ card, entry });
    }
  }
  if (!matches.length) {
    throw new AutoEditError('card-missing', `card ${cardId}${wantVersion != null ? `@${wantVersion}` : ''} is not published or is no longer available`, {
      where: cardId, exitCode: 2, data: { cardId, version: wantVersion },
    });
  }
  matches.sort((a, b) => (
    Number(b.card.version ?? 1) - Number(a.card.version ?? 1)
    || (SCOPE_RANK[a.entry.pkg.scope] ?? 9) - (SCOPE_RANK[b.entry.pkg.scope] ?? 9)
    || cmpStr(a.entry.pkg.packageId, b.entry.pkg.packageId)
  ));
  return { ...matches[0].card };
}

/* ── task feedback ───────────────────────────────────────────────────────── */

const FEEDBACK_DELIVERY_KINDS = new Set(['retrieved', 'provided', 'tried', 'adopted']);

function feedbackKindOf(payload) {
  return payload?.kind ?? payload?.event ?? payload?.eventType ?? payload?.type ?? null;
}

function explicitReasonOf(payload) {
  if (typeof payload?.userReason === 'string' && payload.userReason.trim()) return payload.userReason.trim();
  return null;
}

async function projectRootFor(root) {
  if (root) return resolve(String(root));
  return findProjectRoot(process.cwd());
}

async function feedbackDirOf(root, taskId) {
  return join(resolve(root), '.film', 'auto-edit', 'tasks', taskId, 'feedback');
}

/** Whether a stored feedback record is explicit preference evidence (only an explicit userReason counts). */
export function isPreferenceEvidence(record) {
  return Boolean(record && typeof record === 'object' && typeof record.userReason === 'string' && record.userReason.trim());
}

/** Preference evidence from feedback records: explicit `userReason` only; a bare revert/change creates none. */
export function preferenceEvidenceOf(records = []) {
  return asArray(records)
    .filter(isPreferenceEvidence)
    .map((r) => ({
      eventId: r.eventId ?? null,
      taskId: r.taskId ?? null,
      kind: r.kind ?? null,
      cardId: r.cardId ?? null,
      cardVersion: r.cardVersion ?? null,
      userReason: r.userReason.trim(),
      recordedAt: r.recordedAt ?? null,
    }));
}

/**
 * Record one explicit task feedback event at `.film/auto-edit/tasks/<taskId>/feedback/<eventId>.json`.
 * Idempotent by `eventId`: same normalized payload hash returns the existing record unchanged; a different payload
 * throws `event-id-conflict` and preserves the stored record. Rejects delivery/use events (`retrieved`, `provided`,
 * `tried`, `adopted`) for revoked sources/cards with `source-revoked` / `card-revoked`; historical `reverted` events
 * stay recordable. A `reverted` event without `userReason` is only a revert, never a preference.
 * @param {{ root?: string, home?: string, taskId: string, eventId: string, payload: any, now?: number, packages?: any }} options
 */
export async function recordFeedback({ root, home, taskId, eventId, payload, now, packages } = /** @type {any} */ ({})) {
  const rootDir = await projectRootFor(root);
  const task = assertId(taskId, 'taskId');
  const event = assertId(eventId, 'eventId');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AutoEditError('invalid-event', 'feedback payload must be an object', { where: 'payload', exitCode: 2 });
  }
  if (payload.eventId != null && String(payload.eventId) !== event) {
    throw new AutoEditError('invalid-event', 'payload.eventId does not match the event id', { where: 'payload.eventId', expected: event, actual: payload.eventId, exitCode: 2 });
  }
  const kind = feedbackKindOf(payload);
  if (!EVENT_KINDS.includes(kind)) {
    throw new AutoEditError('invalid-event', `event kind must be one of ${EVENT_KINDS.join(', ')}`, { where: 'payload.kind', expected: [...EVENT_KINDS], actual: kind ?? null, exitCode: 2 });
  }
  const normalized = JSON.parse(JSON.stringify(payload));
  const payloadHash = hashCanonical(normalized);
  const userReason = explicitReasonOf(normalized);
  const cardId = typeof normalized.cardId === 'string' ? normalized.cardId : null;
  const cardVersion = Number.isInteger(Number(normalized.cardVersion ?? normalized.version))
    ? Number(normalized.cardVersion ?? normalized.version)
    : null;

  /* revocation means no delivery/use: refuse delivery/use events for revoked sources or cards */
  if (FEEDBACK_DELIVERY_KINDS.has(kind)) {
    const h = resolveExperienceHome({ home, root: rootDir });
    let loaded = packages;
    if (!loaded) { try { loaded = await loadPackages({ home: h }); } catch { loaded = null; } }
    let ledger = !Array.isArray(loaded) ? loaded?.ledger : null;
    if (!ledger) { try { ledger = await loadRevocationLedger({ home: h }); } catch { ledger = null; } }
    const revokedNow = new Set();
    for (const [id, entry] of Object.entries(ledger?.sources ?? {})) {
      const st = /** @type {any} */ (entry)?.state;
      if (st === 'revoking' || st === 'revoked' || st == null) revokedNow.add(id);
    }
    /* package-local revocation is part of effective availability too */
    const localCards = new Set();
    for (const pkg of usablePackagesOf(loaded)) {
      const local = normalizeRevocations(pkg.manifest?.revocations ?? pkg.manifest?.revoked ?? null);
      for (const id of local.sources) revokedNow.add(id);
      for (const id of local.cards) localCards.add(id);
    }
    const refs = sourceRefsOf(normalized);
    for (const ref of refs) {
      if (revokedNow.has(ref)) {
        throw new AutoEditError('source-revoked', `source ${ref} is revoked; ${kind} feedback cannot be recorded as delivery/use`, { where: ref, exitCode: 2, data: { sourceId: ref } });
      }
    }
    if (cardId) {
      const removedCards = new Set(localCards);
      for (const entry of Object.values(ledger?.sources ?? {})) {
        const st = /** @type {any} */ (entry)?.state;
        if (st === 'revoking' || st === 'revoked') for (const id of asArray(/** @type {any} */ (entry).removedCardIds ?? /** @type {any} */ (entry).removedCards)) removedCards.add(String(id));
      }
      if (removedCards.has(cardId)) {
        throw new AutoEditError('card-revoked', `card ${cardId} was removed by source revocation; ${kind} feedback cannot be recorded as delivery/use`, { where: cardId, exitCode: 2, data: { cardId } });
      }
      const rawCards = [];
      for (const pkg of usablePackagesOf(loaded)) {
        for (const card of pkg.cards ?? []) {
          if (card && card.cardId === cardId && (cardVersion == null || Number(card.version ?? 1) === cardVersion)) rawCards.push(card);
        }
      }
      if (rawCards.length) {
        if (!ledger || !loaded) { /* cannot evaluate availability → leave to packages */ }
        else {
          const ctx = buildContext({ loaded: usablePackagesOf(loaded), ledger, nowMs: now ?? Date.now(), scopeFilter: null });
          let anyUsable = false;
          for (const entry of ctx.entries) {
            for (const card of entry.pkg.cards ?? []) {
              if (card && card.cardId === cardId && (cardVersion == null || Number(card.version ?? 1) === cardVersion) && entry.cardUsable(card)) anyUsable = true;
            }
          }
          if (!anyUsable) {
            throw new AutoEditError('card-revoked', `card ${cardId} is not published or is revoked; ${kind} feedback cannot be recorded as delivery/use`, { where: cardId, exitCode: 2, data: { cardId } });
          }
        }
      }
    }
  }

  const abs = await safeProjectPath(rootDir, `.film/auto-edit/tasks/${task}/feedback/${event}.json`);
  let existing = null;
  try { existing = await readJson(abs); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') {
      if (e instanceof SyntaxError) throw new AutoEditError('event-id-conflict', `existing feedback ${event} is corrupt; refusing to overwrite it`, { where: abs, exitCode: 1 });
    }
  }
  if (existing) {
    if (existing.payloadHash === payloadHash) return existing;
    throw new AutoEditError('event-id-conflict', `event ${event} already exists with a different payload`, { where: abs, expected: existing.payloadHash, actual: payloadHash, exitCode: 2 });
  }
  const recordedAt = isoNow(now);
  const record = {
    schema: FEEDBACK_SCHEMA,
    eventId: event,
    taskId: task,
    kind,
    cardId,
    cardVersion,
    hitReason: normalized.hitReason ?? null,
    delivered: normalized.delivered ?? null,
    tried: normalized.tried ?? (kind === 'tried' ? true : null),
    adopted: normalized.adopted ?? (kind === 'adopted' ? true : null),
    candidateDiff: normalized.candidateDiff ?? null,
    rework: normalized.rework ?? null,
    userReason,
    explicit: Boolean(userReason),
    sourceRefs: sourceRefsOf(normalized),
    payload: normalized,
    payloadHash,
    processing: { state: 'recorded', formatVersion: 1, at: recordedAt },
    recordedAt,
  };
  await writeJsonAtomic(abs, record);
  return record;
}

/** Read the stored feedback events of one task (or of every task when `taskId` is omitted). */
export async function feedbackEvents({ root, taskId } = {}) {
  const rootDir = await projectRootFor(root);
  /** @type {string[]} */
  const tasks = [];
  if (taskId != null) tasks.push(assertId(taskId, 'taskId'));
  else {
    const base = join(rootDir, '.film', 'auto-edit', 'tasks');
    try {
      for (const e of await readdir(base, { withFileTypes: true })) if (e.isDirectory()) tasks.push(e.name);
    } catch { /* no tasks */ }
    tasks.sort(cmpStr);
  }
  /** @type {any[]} */
  const events = [];
  const warnings = [];
  for (const t of tasks) {
    const dir = await feedbackDirOf(rootDir, t);
    let names;
    try { names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort(cmpStr); }
    catch { continue; }
    for (const name of names) {
      try { events.push(await readJson(join(dir, name))); }
      catch (e) { warnings.push({ code: 'feedback-unreadable', file: join(dir, name), message: e instanceof Error ? e.message : String(e) }); }
    }
  }
  events.sort((a, b) => cmpStr(String(a.recordedAt ?? ''), String(b.recordedAt ?? '')) || cmpStr(String(a.eventId ?? ''), String(b.eventId ?? '')));
  return { taskIds: tasks, events, warnings };
}

/**
 * Summarize feedback without inferring long-term preferences from bare reverts/changes: `preferenceEvidence` holds only
 * records carrying an explicit `userReason`; raw events are kept separately in `events`.
 * @param {{ root?: string, taskId?: string }} [options]
 */
export async function feedbackSummary({ root, taskId } = {}) {
  const { events, warnings, taskIds } = await feedbackEvents({ root, taskId });
  const counts = /** @type {Record<string, number>} */ ({ retrieved: 0, provided: 0, tried: 0, adopted: 0, reverted: 0, total: events.length });
  /** @type {Record<string, any>} */
  const byCard = {};
  for (const ev of events) {
    if (Object.prototype.hasOwnProperty.call(counts, ev.kind)) counts[ev.kind] += 1;
    const key = `${ev.cardId ?? '(none)'}@${ev.cardVersion ?? '-'}`;
    if (!byCard[key]) byCard[key] = { cardId: ev.cardId ?? null, cardVersion: ev.cardVersion ?? null, counts: { retrieved: 0, provided: 0, tried: 0, adopted: 0, reverted: 0, total: 0 }, explicitReasons: [] };
    const slot = byCard[key];
    slot.counts.total += 1;
    if (Object.prototype.hasOwnProperty.call(slot.counts, ev.kind)) slot.counts[ev.kind] += 1;
    if (isPreferenceEvidence(ev)) slot.explicitReasons.push({ eventId: ev.eventId, kind: ev.kind, userReason: ev.userReason.trim() });
  }
  return {
    schema: FEEDBACK_SUMMARY_SCHEMA,
    ...(taskId != null ? { taskId } : { taskIds }),
    counts,
    byCard,
    events,
    preferenceEvidence: preferenceEvidenceOf(events),
    preferenceInference: 'explicit-user-reason-only',
    warnings,
  };
}

/* ── held-out eval leakage (T15) ─────────────────────────────────────────── */

function collectLeakageGroups({ groups = [], cases = [] }) {
  /** @type {Map<string, { groupId: string, type: string, members: Set<string> }>} */
  const groupMap = new Map();
  const allIds = new Set();
  const addMember = (/** @type {string} */ groupId, /** @type {string} */ type, /** @type {unknown} */ rawId) => {
    if (rawId == null || rawId === '') return;
    const id = String(rawId);
    allIds.add(id);
    let g = groupMap.get(groupId);
    if (!g) { g = { groupId, type, members: new Set() }; groupMap.set(groupId, g); }
    g.members.add(id);
  };
  for (const c of asArray(cases)) {
    if (!c || typeof c !== 'object') continue;
    const id = c.caseId ?? c.sampleId ?? c.id;
    if (id == null) continue;
    const sid = String(id);
    allIds.add(sid);
    const keys = [
      ['creator', c.creator ?? c.author],
      ['series', c.series ?? c.seriesId],
      ['source-material', c.sourceMaterialId ?? c.sourceMaterial ?? c.materialId ?? c.sourceMaterialFingerprint ?? c.sourceFingerprint ?? c.fingerprint ?? c.sourceHash],
      ['near-duplicate', c.nearDuplicateGroup ?? c.duplicateGroup],
      ['group', c.groupId ?? c.sampleGroup],
    ];
    for (const [type, val] of keys) {
      if (val == null || val === '') continue;
      addMember(`${type}:${String(val)}`, type, sid);
    }
    /* nearDuplicateOf points at another sample: both sides belong to the same leak group */
    const ndRef = c.nearDuplicateOf;
    if (ndRef != null && ndRef !== '') {
      const target = typeof ndRef === 'object' ? (ndRef.caseId ?? ndRef.sampleId ?? ndRef.id ?? null) : ndRef;
      if (target != null && target !== '') {
        const gid = `near-duplicate:${String(target)}`;
        addMember(gid, 'near-duplicate', sid);
        addMember(gid, 'near-duplicate', target);
        allIds.add(String(target));
      }
    }
  }
  for (const g of asArray(groups)) {
    if (!g || typeof g !== 'object') continue;
    const ids = [];
    for (const field of ['ids', 'sampleIds', 'members', 'caseIds']) {
      for (const x of asArray(g[field])) ids.push(x && typeof x === 'object' ? (x.caseId ?? x.sampleId ?? x.id) : x);
    }
    const type = { groupId: g.groupId ?? g.id ?? null, type: g.type ?? g.kind ?? 'group', ids };
    const gid = type.groupId ?? (g.nearDuplicateOf ? `near-duplicate:${typeof g.nearDuplicateOf === 'object' ? g.nearDuplicateOf.caseId ?? g.nearDuplicateOf.id : g.nearDuplicateOf}` : `${type.type}:${type.ids.map(String).sort(cmpStr).join(',') || shortId(JSON.stringify(g))}`);
    for (const id of type.ids) addMember(gid, type.type, id);
    for (const field of ['nearDuplicateOf', 'of']) {
      const ref = g[field];
      if (ref != null) addMember(gid, type.type, ref && typeof ref === 'object' ? (ref.caseId ?? ref.sampleId ?? ref.id) : ref);
    }
  }
  return { groupMap, allIds };
}

/**
 * Flag held-out eval samples whose subject group (creator, series, same source material, near-duplicate or explicit
 * group) also contains samples outside the eval set; leaked eval ids are quarantined from the eval set.
 * @param {{ groups?: any[], evalSetIds?: Iterable<string>, cases?: any[] }} [options]
 */
export function leakageCheck({ groups = [], evalSetIds = [], cases = [] } = {}) {
  const evalList = uniq((evalSetIds instanceof Set ? [...evalSetIds] : asArray(evalSetIds)).map(String));
  const evalSet = new Set(evalList);
  const { groupMap } = collectLeakageGroups({ groups, cases });
  const leakedGroups = [];
  const quarantined = new Set();
  for (const g of groupMap.values()) {
    const evalIds = [...g.members].filter((id) => evalSet.has(id)).sort(cmpStr);
    const otherIds = [...g.members].filter((id) => !evalSet.has(id)).sort(cmpStr);
    if (!evalIds.length || !otherIds.length) continue;
    leakedGroups.push({ groupId: g.groupId, type: g.type, evalIds, otherIds });
    for (const id of evalIds) quarantined.add(id);
  }
  leakedGroups.sort((a, b) => cmpStr(a.groupId, b.groupId));
  const quarantinedIds = [...quarantined].sort(cmpStr);
  const cleanEval = evalList.filter((id) => !quarantined.has(id));
  return {
    schema: LEAKAGE_SCHEMA,
    evalSetIds: evalList,
    evalSet: cleanEval,
    quarantinedIds,
    leakedGroups,
    clean: leakedGroups.length === 0,
  };
}

/**
 * Split samples into induction and a clean held-out eval set: any intended eval sample whose group leaks into the
 * induction pool is quarantined out of eval (kept in the induction set, never in eval).
 * @param {{ cases?: any[], groups?: any[], evalSetIds?: Iterable<string> }} [options]
 */
export function splitEvalGroups({ cases = [], groups = [], evalSetIds = [] } = {}) {
  const check = leakageCheck({ groups, cases, evalSetIds });
  const { allIds } = collectLeakageGroups({ groups, cases });
  for (const id of check.evalSetIds) allIds.add(id);
  const cleanEvalSet = new Set(check.evalSet);
  return {
    schema: LEAKAGE_SCHEMA,
    inductionIds: [...allIds].filter((id) => !cleanEvalSet.has(id)).sort(cmpStr),
    evalIds: check.evalSet,
    evalSetIds: check.evalSetIds,
    quarantinedIds: check.quarantinedIds,
    leakedGroups: check.leakedGroups,
    clean: check.clean,
  };
}



