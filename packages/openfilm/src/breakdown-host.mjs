// @ts-check
/**
 * The openfilm side of the evidence package: a project's media, each file as a source ref, and one analysis directory
 * shared by the CLI and Studio. Nothing here writes into the project except `cardsOf`, which stores evidence under
 * `.film/analysis/`; the read commands build the same host and never create a folder.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCards } from './cards-store.mjs';
import { inferRole, inspectFile } from './inspect.mjs';
import { createAnalysisIndexer } from './analysis-index.mjs';
import { FOUND, MADE, readMade } from '../studio/server/media-made.mjs';
import { listFiles, readable } from '../studio/server/files.mjs';

export const ANALYSIS_DIR = '.film/analysis';

/** A failure the CLI can name in its envelope: `not-media`, `not-found`, `not-supported`, `busy`. */
export class HostError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'HostError';
    this.code = code;
  }
}

/** Follow one dotted provider path, e.g. `frame.ocr`. @param {any} providers @param {string | null | undefined} path */
function providerAt(providers, path) {
  if (!path) return undefined;
  let node = providers;
  for (const part of String(path).split('.')) {
    if (!node || (typeof node !== 'object' && typeof node !== 'function')) return undefined;
    node = node[part];
  }
  return node;
}

/**
 * The provider's own release, when it publishes one. It is part of a plan's
 * binding, so a provider upgrade invalidates plans made under the old one.
 * @param {any} providers @param {string | null | undefined} path
 */
function providerVersionOf(providers, path) {
  const node = providerAt(providers, path);
  const version = node?.version;
  return typeof version === 'string' || typeof version === 'number' ? version : null;
}

/** @param {string} project */
export const analysisDir = (project) => join(resolve(project), ...ANALYSIS_DIR.split('/'));

/** @param {string} p */
const posix = (p) => String(p).replace(/\\/g, '/');

/** Same path, however the file system spells its case. @param {string} a @param {string} b */
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** The sha256 of a file's bytes, streamed so a long source does not sit in memory. @param {string} abs */
function sha256File(abs) {
  return new Promise((/** @type {(v: string) => void} */ keep, /** @type {(e: any) => void} */ fail) => {
    const hash = createHash('sha256');
    createReadStream(abs)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', fail)
      .on('end', () => keep(hash.digest('hex')));
  });
}

/** @type {Map<string, any>} */
const modules = new Map();

/**
 * The vendored evidence package. It is copied from `packages/breakdown` at install and pack time, so a checkout
 * without it is a setup problem, not a missing feature.
 * @returns {Promise<any>}
 */
export async function loadBreakdown() {
  const url = new URL('../vendor/breakdown/src/index.mjs', import.meta.url);
  const had = modules.get(url.href);
  if (had) return (await had);
  const loading = import(url.href).catch((error) => {
    modules.delete(url.href);
    const hint = 'the breakdown package is not vendored: run `pnpm install` (or `node packages/openfilm/scripts/sync-breakdown.mjs`)';
    throw Object.assign(new Error(`breakdown is unavailable: ${hint}`), { cause: error });
  });
  modules.set(url.href, loading);
  return loading;
}

/**
 * One media file as the package sees it. `id` is the project path; `uri` is where the bytes are; `tech` holds only
 * what inspection established — a missing stream is left out, never zeroed.
 * @param {any} asset an `AssetRecord` from `inspectFile`
 * @param {{ path?: string, abs?: string, bytes?: number }} [options]
 * @returns {{ schema: 'source-ref/0', id: string, uri?: string, sha256: string, bytes?: number, duration: number, tech: Record<string, any> }}
 */
export function sourceRefOf(asset, { path, abs, bytes } = {}) {
  /** @type {Record<string, any>} */
  const tech = {};
  if (Number.isFinite(asset.width) && asset.width > 0) tech.width = asset.width;
  if (Number.isFinite(asset.height) && asset.height > 0) tech.height = asset.height;
  if (Number.isFinite(asset.fps) && asset.fps > 0) tech.fps = asset.fps;
  if (asset.video?.codec) tech.codec = asset.video.codec;
  if (asset.audio && Number(asset.audio.sampleRate) > 0 && Number(asset.audio.channels) > 0) {
    tech.audio = {
      sr: Math.round(asset.audio.sampleRate),
      ch: Math.round(asset.audio.channels),
      ...(asset.audio.codec ? { codec: asset.audio.codec } : {}),
    };
  }
  return {
    schema: 'source-ref/0',
    id: posix(path ?? asset.path),
    ...(abs ? { uri: pathToFileURL(abs).href } : {}),
    sha256: String(asset.sha256).toLowerCase(),
    ...(bytes != null && Number.isFinite(bytes) && bytes >= 0 ? { bytes } : {}),
    duration: Number.isFinite(asset.duration) && asset.duration > 0 ? asset.duration : 0,
    tech,
  };
}

/**
 * How a file came into the film. What a service recorded beats what its path suggests.
 * @param {{ made?: { verb?: string } | undefined, role?: string }} [facts]
 * @returns {'generated' | 'found' | 'reference' | 'example' | 'imported'}
 */
export function originOf({ made, role } = {}) {
  const verb = typeof made?.verb === 'string' ? made.verb : '';
  if (MADE.has(verb)) return 'generated';
  if (FOUND.has(verb)) return 'found';
  if (role === 'reference') return 'reference';
  if (role === 'example') return 'example';
  return 'imported';
}

export const LOCK_WAIT_MS = 10_000;
export const LOCK_TAKEOVER_MS = 10 * 60_000;

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The lock a writer holds while it fills `.film/analysis/`. A second writer waits, then fails with `busy`; a lock left
 * by a process that died is taken over after `takeoverMs`.
 * @param {string} project
 * @param {() => Promise<T>} work
 * @param {{ waitMs?: number, takeoverMs?: number, now?: () => number }} [options]
 * @template T
 * @returns {Promise<T>}
 */
export async function withAnalysisLock(project, work, { waitMs = LOCK_WAIT_MS, takeoverMs = LOCK_TAKEOVER_MS, now = Date.now } = {}) {
  const dir = analysisDir(project);
  await mkdir(dir, { recursive: true });
  const file = join(dir, '.lock');
  const started = now();
  let delay = 50;
  for (;;) {
    try {
      const handle = await open(file, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: now() }));
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
      const held = await heldSince(file);
      if (held != null && now() - held.at > takeoverMs) {
        await removeLock(file);
        continue;
      }
      if (now() - started >= waitMs) {
        throw new HostError('busy', `another analysis is writing ${dir}${held == null ? '' : ` (pid ${held.pid}, since ${new Date(held.at).toISOString()})`}`);
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
  }
  try {
    return await work();
  } finally {
    await removeLock(file);
  }
}

/**
 * When the lock was taken, and by which process; null when it is gone or unreadable.
 * @param {string} file
 * @returns {Promise<{ pid?: number, at: number } | null>}
 */
async function heldSince(file) {
  try {
    const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
    let pid;
    let at = info.mtimeMs;
    try {
      const parsed = JSON.parse(text);
      if (Number.isFinite(parsed?.at)) at = parsed.at;
      if (Number.isFinite(parsed?.pid)) pid = parsed.pid;
    } catch { /* an older or half-written lock: its time on disk says enough */ }
    return { pid, at };
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

/** Windows may refuse a delete while another process still has the file open. @param {string} file */
async function removeLock(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(file, { force: true });
      return;
    } catch (error) {
      if (attempt >= 9) throw error;
      await sleep(20 * (attempt + 1));
    }
  }
}

/**
 * @typedef {{ path: string, abs: string, size: number, mtime: number, kind: 'video' | 'audio' | 'image' }} MediaFile
 * @typedef {{
 *   project: string,
 *   engine: any,
 *   store: any,
 *   storeDir: string,
 *   media(): Promise<MediaFile[]>,
 *   lookup(key: string, options?: { sha256?: string }): Promise<MediaFile>,
 *   sourceOf(file: string | MediaFile, options?: { sha256?: string }): Promise<any>,
 *   recordsOf(sha256: string): Promise<any[]>,
 *   audioMapOf(source: any): Promise<any>,
 *   indexAnalysis(): Promise<Record<string, any>>,
 *   tagCardOf(source: any): Promise<any>,
 *   buildEnrichPlan(parts: { tagCard: any, field: string, toolId: string, source: any }): Promise<any>,
 *   planStatus(plan: any, parts: { tagCard: any, sourceSha: string, now?: Date }): { ok: boolean, reason: string },
 *   madeOf(fp: string): any,
 *   cardsOf(source: any, options?: { force?: boolean, budget?: any }): Promise<{ cards: any[], skipped: string[], costMs: number, cached: boolean }>,
 *   probe(id: string, options?: { source: any, level?: 'S' | 'M' | 'L' | 'XL', wallMs?: number }): Promise<{ id: string, records: any[], caps: string[], costMs: number }>,
 *   close(): Promise<void>
 * }} BreakdownHost
 */

/**
 * A project opened for breakdown work. Providers may be injected (the tests use synthetic ones); by default they are
 * the system ffmpeg/ffprobe.
 * @param {{
 *   project: string,
 *   ffmpeg?: string,
 *   ffprobe?: string,
 *   providers?: any,
 *   vad?: (source: any, options?: { sr?: number }) => Promise<any>,
 *   inspect?: typeof inspectFile,
 *   list?: typeof listFiles
 * }} options
 * @returns {Promise<BreakdownHost>}
 */
export async function createBreakdownHost({
  project,
  ffmpeg = 'ffmpeg',
  ffprobe = 'ffprobe',
  providers,
  vad,
  inspect = inspectFile,
  list = listFiles,
}) {
  const lib = await loadBreakdown();
  const root = resolve(project);
  const storeDir = analysisDir(root);
  const store = lib.createDirectoryStore({ dir: storeDir });
  const base = providers ?? lib.createFfmpegProviders({ ffmpeg, ffprobe });
  const all = vad ? { ...base, audio: { ...(base.audio ?? {}), vad } } : base;
  const engine = lib.createBreakdown({ providers: all, store, budget: lib.createBudget({ level: 'L' }) });

  /** @type {Promise<MediaFile[]> | undefined} */
  let listing;
  /** @type {Promise<any> | undefined} */
  let priceTable;

  /** The project's price table. A missing file prices nothing; a broken one is an error, not a free quote. */
  function pricesOf() {
    priceTable ??= readFile(join(root, '.film', 'enrich-prices.json'), 'utf8')
      .then((text) => {
        try {
          return lib.parsePrices(JSON.parse(text));
        } catch (error) {
          throw new HostError('prices-invalid', `.film/enrich-prices.json: ${error instanceof Error ? error.message : String(error)}`);
        }
      })
      .catch((error) => {
        if (error instanceof HostError) throw error;
        if (error?.code === 'ENOENT') return null;
        priceTable = undefined;
        throw new HostError('prices-invalid', `.film/enrich-prices.json: ${error instanceof Error ? error.message : String(error)}`);
      });
    return priceTable;
  }

  /** Every video, sound and picture the project lists, resolved to where its bytes are. @returns {Promise<MediaFile[]>} */
  function allMedia() {
    listing ??= (async () => {
      const files = (await list(root)).files;
      /** @type {MediaFile[]} */
      const out = [];
      for (const file of files) {
        if (file.kind !== 'video' && file.kind !== 'audio' && file.kind !== 'image') continue;
        let abs;
        try {
          abs = readable(root, file.path);
        } catch {
          continue; // a link leading nowhere is not a file this run can read
        }
        out.push({
          path: posix(file.path),
          abs,
          size: file.size,
          mtime: file.mtime,
          kind: /** @type {'video' | 'audio' | 'image'} */ (file.kind),
        });
      }
      return out.sort((a, b) => a.path.localeCompare(b.path));
    })().catch((error) => {
      listing = undefined;
      throw error;
    });
    return listing;
  }

  return {
    project: root,
    engine,
    store,
    storeDir,

    async media() {
      return (await allMedia()).filter((file) => file.kind === 'video' || file.kind === 'audio');
    },

    /**
     * A file the person named: a project path, an absolute path inside the project, or a prefix of the sha256 a card
     * already carries.
     * @param {string} key
     * @returns {Promise<MediaFile>}
     */
    async lookup(key) {
      const text = String(key ?? '').trim();
      if (!text) throw new HostError('not-found', 'which file?');
      const media = await allMedia();

      if (/^[0-9a-fA-F]{6,64}$/.test(text)) {
        const prefix = text.toLowerCase();
        /* 1. the cards index, when it has a matching entry */
        const cards = await openCards(root);
        const hit = Object.entries(cards.raw.media)
          .find(([, entry]) => typeof entry.sha256 === 'string' && entry.sha256.toLowerCase().startsWith(prefix));
        if (hit) {
          const file = media.find((entry) => samePath(entry.path, posix(hit[0])));
          if (!file) throw new HostError('not-found', `${hit[0]} has a card but is not in the project now`);
          return file;
        }
        /* 2. the asset manifest's verified sha256: the file's bytes must still hash to it */
        try {
          const manifest = JSON.parse(await readFile(join(root, '.film', 'assets.json'), 'utf8'));
          for (const asset of Array.isArray(manifest?.assets) ? manifest.assets : []) {
            const sha = typeof asset?.sha256 === 'string' ? asset.sha256.toLowerCase() : '';
            if (!sha.startsWith(prefix)) continue;
            const file = media.find((entry) => samePath(entry.path, posix(asset.path)));
            if (!file) continue;
            const real = await sha256File(file.abs).catch(() => null);
            if (real === sha) return file;
          }
        } catch { /* no manifest: the analysis store may still identify the file */ }
        /* 3. stored analysis directories are keyed by the content sha256: hash the project's media to find which it is */
        /** @type {string[]} */
        let dirs = [];
        try { dirs = await readdir(analysisDir(root)); } catch { /* no analysis store */ }
        const wanted = new Set(dirs.filter((name) => /^[0-9a-fA-F]{64}$/.test(name) && name.toLowerCase().startsWith(prefix)).map((name) => name.toLowerCase()));
        if (wanted.size) {
          for (const file of media) {
            const real = await sha256File(file.abs).catch(() => null);
            if (real && wanted.has(real)) return file;
          }
        }
        throw new HostError('not-found', `no material card or stored analysis has a sha256 starting ${prefix}`);
      }

      if (isAbsolute(text)) {
        const back = relative(root, resolve(text));
        if (!back || back.startsWith('..') || isAbsolute(back)) throw new HostError('not-media', `${text} is outside ${root}`);
        const file = media.find((entry) => samePath(entry.path, posix(back)));
        if (!file) throw new HostError('not-media', `${text} is not a video, sound or picture in the project`);
        return file;
      }

      const rel = posix(text).replace(/^\.\//, '');
      const file = media.find((entry) => samePath(entry.path, rel));
      if (!file) throw new HostError('not-media', `${text} is not a video, sound or picture in ${root}`);
      return file;
    },

    /**
     * Inspect one file as the package's source. When the caller already has the sha256 (a card was stored), the bytes
     * are not read again.
     * @param {string | MediaFile} file
     * @param {{ sha256?: string }} [options]
     */
    async sourceOf(file, { sha256 } = {}) {
      const entry = typeof file === 'string' ? await /** @type {any} */ (this).lookup(file) : file;
      const asset = await inspect(entry.abs, { sha256 });
      const cut = entry.path.lastIndexOf('/');
      const role = inferRole({ path: entry.path, dir: cut > 0 ? entry.path.slice(0, cut) : undefined });
      const info = await stat(entry.abs);
      return sourceRefOf({ ...asset, role }, { path: entry.path, abs: entry.abs, bytes: info.size });
    },

    /** Every evidence record the store holds for one source. @param {string} sha256 */
    async recordsOf(sha256) {
      const sets = await store.list({ source: String(sha256).toLowerCase() });
      return sets.flatMap((/** @type {any} */ set) => set.records);
    },

    /**
     * Project the audio evidence of one source into `audio-map/0`. Reading
     * measures nothing: the map only rearranges records that already exist.
     * @param {any} source
     */
    async audioMapOf(source) {
      const records = (await /** @type {any} */ (this).recordsOf(source.sha256)).filter((/** @type {any} */ record) => lib.isAudioCap(record.cap));
      return lib.buildAudioMap({ source: { sha256: source.sha256, duration: source.duration }, records });
    },

    /**
     * Rebuild `.film/analysis/index.json` from the evidence on disk. The index is
     * derived data: building it never measures anything, and the lock keeps a
     * reader from seeing a half-written file.
     */
    async indexAnalysis() {
      const indexer = createAnalysisIndexer({ project: root });
      return withAnalysisLock(root, async () => {
        const index = await indexer.build();
        await indexer.write(index);
        return index;
      });
    },

    /**
     * The complete card for one source: every evidence record it has, projected
     * into named facts. Reading never writes; a probe is how evidence grows.
     * @param {any} source
     */
    async tagCardOf(source) {
      const records = await /** @type {any} */ (this).recordsOf(source.sha256);
      return lib.projectTagCard({ source, records, providers: all });
    },

    /**
     * Turn one gap into a plan. Only a tool this environment can actually run
     * may be planned; the price comes from the project table (or is unknown),
     * and the consent comes from the price and the effects.
     * @param {{ tagCard: any, field: string, toolId: string, source: any }} parts
     */
    async buildEnrichPlan({ tagCard, field, toolId, source }) {
      const tool = lib.toolsForField(field, { providers: all }).find((/** @type {any} */ entry) => entry.id === toolId);
      if (!tool) throw new HostError('tool-unavailable', `${toolId} cannot fill ${field} in this environment`);
      const prices = await pricesOf();
      return lib.buildPlan({
        tagCard,
        field,
        tool,
        source,
        durationSec: source.duration,
        prices,
        providerVersion: providerVersionOf(all, tool.provider),
      });
    },

    /**
     * Whether a plan still describes the card, tool and provider in front of us.
     * @param {any} plan
     * @param {{ tagCard: any, sourceSha: string, now?: Date }} current
     */
    planStatus(plan, { tagCard, sourceSha, now = new Date() }) {
      const tool = lib.toolsForField(plan.field, { providers: all }).find((/** @type {any} */ entry) => entry.id === plan.tool.id);
      if (!tool) return { ok: false, reason: 'tool-changed' };
      return lib.planMatches(plan, {
        tagCard,
        sourceSha,
        now,
        toolVersion: tool.version,
        providerVersion: providerVersionOf(all, tool.provider),
      });
    },

    /** What the project recorded of how one file was made, by fingerprint. @param {string} fp */
    madeOf(fp) {
      return readMade(root)[String(fp ?? '')];
    },

    /**
     * Build (or rebuild) the cards a source supports: colour when it has a picture, sound when it has an audio stream.
     * @param {any} source
     * @param {{ force?: boolean, budget?: any }} [options]
     */
    async cardsOf(source, { force = false, budget } = {}) {
      /** @type {('color' | 'audio')[]} */
      const kinds = [];
      if (Number(source?.tech?.width) > 0 && Number(source?.tech?.height) > 0) kinds.push('color');
      if (source?.tech?.audio) kinds.push('audio');
      if (!kinds.length) throw new HostError('not-supported', `${source?.id ?? 'the file'} has neither a picture nor a sound`);
      /** @type {any[]} */
      const cards = [];
      /** @type {string[]} */
      const skipped = [];
      let cached = true;
      let costMs = 0;
      for (const kind of kinds) {
        const result = await engine.materialize(source, { kind, force, budget });
        cards.push(...result.cards);
        skipped.push(...result.skipped);
        cached = cached && result.cached;
        costMs += result.costMs;
      }
      return { cards, skipped, costMs, cached };
    },

    /**
     * Run one capability afresh and store its records. A missing model or provider is an answer, not an error: the
     * record says `unsupported` so a reader never turns "not measured" into 0%. Range capabilities require an
     * explicit `[t0, t1)`; a stored range probe is a pure function and may come back `cached: true`.
     * @param {string} id
     * @param {{ source?: any, range?: { t0: number, t1: number }, level?: 'S' | 'M' | 'L' | 'XL', wallMs?: number }} [options]
     */
    async probe(id, { source, range, level = 'M', wallMs = 120_000 } = {}) {
      engine.registry.get(id); // an unknown id fails here, before any work
      /* The G10 gate (SPEC-016 §10.3): a capability that failed its fixed real-corpus bar does not run at all. */
      const refusal = lib.refusalFor(id);
      if (refusal) throw new HostError('vetoed-capability', refusal);
      /** @type {import('../../breakdown/src/schema/evidence.mjs').EvidenceRecord['target'] | undefined} */
      let target;
      if (range) {
        let asked;
        try {
          /* The evidence target keeps the span the caller asked for: `look` matches stored evidence to film clips by
             milliseconds, and snapping to frames belongs to `range.boundary`, which records `frames`/`deltaMs`. */
          asked = lib.normalizeRange({ t0: Number(range.t0), t1: Number(range.t1), duration: source?.duration });
        } catch (error) {
          throw new HostError('invalid-range', error instanceof Error ? error.message : String(error));
        }
        target = { type: 'range', t0: asked.t0, t1: asked.t1 };
      } else if (String(id).startsWith('range.')) {
        throw new HostError('invalid-range', `${id} needs an explicit range (--range t0:t1)`);
      }
      try {
        return await engine.probe(id, { source, target, budget: lib.createBudget({ level, wallMs }) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/budget/i.test(message)) throw new HostError('budget-exceeded', message);
        throw error;
      }
    },

    async close() { /* the directory store holds no open handles */ },
  };
}
