// @ts-check
/**
 * Electron-main helpers for auto-edit context delivery (SPEC-031 §5.2).
 *
 * Pure cursor, delivery and budget helpers live in `auto-edit-context-pure.mjs` (also bundled by the chat renderer).
 * This module adds file reads for attachment images, ACP block assembly and log classification; it has no Electron
 * imports, so `node --test` covers it directly:
 *   - context text and images are budgeted (4 KiB initial, 2 KiB incremental, at most 2 context images), appended after
 *     the user's own words and explicit attachments, and filtered by image capability;
 *   - operational log records are whitelisted and contain no prompt text, transcript, image path or model body;
 *     model-payload diagnostics are opt-in and pruned after 7 days.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CONTEXT_MAX_IMAGES,
  DEFAULT_IMAGE_TYPES,
  MODEL_PAYLOAD_LOG_KEEP_DAYS,
  OPERATIONAL_LOG_KEEP_DAYS,
  PROMPT_IMAGE_MAX_CHARS,
  PROMPT_IMAGES_MAX,
  clipUtf8,
  contextBudget,
  isSafeAttachmentRef,
  shouldPersistModelPayload,
  utf8Bytes,
} from './auto-edit-context-pure.mjs';

export * from './auto-edit-context-pure.mjs';

/** Largest raw attachment read for a context image (base64 stays under PROMPT_IMAGE_MAX_CHARS). */
const ATTACHMENT_MAX_BYTES = 6 * 1024 * 1024;

const EXTENSION_TYPES = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
});

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** One uploadable image, or null. @typedef {{ data: string, mimeType: string }} ImageBlock */
function validImage(image, { imageTypes, maxImageChars }) {
  if (!isRecord(image)) return null;
  if (typeof image.data !== 'string' || !image.data) return null;
  if (image.data.length > maxImageChars) return null;
  if (!imageTypes.has(image.mimeType)) return null;
  return { data: image.data, mimeType: image.mimeType };
}

/** Whether `abs` is strictly below `root` (lexical containment; both paths are already resolved). */
function strictlyInside(root, abs) {
  const rel = relative(root, abs);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve a project-relative attachment to an existing regular file safely inside the project root.
 *
 * Mirrors `safeProjectPath(root, ref, { allowMissing: false })` synchronously: rejects empty/NUL, absolute, drive,
 * UNC, `..`, Windows ADS (`:`), reserved device names, symlink/junction components, missing paths, directories and
 * anything whose canonical path leaves the real project root. Symlinks are rejected even when they stay inside the
 * project so attachment reads never follow links. Returns null instead of throwing for every unsafe or missing case.
 * @param {string} ref @param {string} cwd
 * @returns {string | null}
 */
export function resolveContextAttachment(ref, cwd) {
  try {
    if (!isSafeAttachmentRef(ref) || typeof cwd !== 'string' || !cwd) return null;
    const root = realpathSync(resolve(cwd));
    const rel = ref.replace(/\\/g, '/');
    if (!strictlyInside(root, resolve(root, rel))) return null;
    const segments = rel.split('/').filter((part) => part && part !== '.');
    if (!segments.length) return null;
    let probe = root;
    for (let i = 0; i < segments.length; i += 1) {
      probe = join(probe, segments[i]);
      const info = lstatSync(probe);
      if (info.isSymbolicLink()) return null;
      if (i < segments.length - 1) {
        if (!info.isDirectory()) return null;
      } else if (!info.isFile()) {
        return null;
      }
    }
    const canonical = realpathSync(probe);
    if (!strictlyInside(root, canonical)) return null;
    return canonical;
  } catch {
    return null;
  }
}

/**
 * Read one context attachment as an image block. Missing, unsafe, symlinked, oversized or non-image refs are skipped.
 * The realpath is re-checked against the real project root before reading the canonical file.
 * @param {string} ref @param {{ cwd?: string, imageTypes?: Set<string> | readonly string[], maxImageChars?: number }} options
 * @returns {ImageBlock | null}
 */
export function loadContextAttachmentImage(ref, {
  cwd,
  imageTypes = DEFAULT_IMAGE_TYPES,
  maxImageChars = PROMPT_IMAGE_MAX_CHARS,
} = {}) {
  try {
    const allowed = imageTypes instanceof Set ? imageTypes : new Set(imageTypes ?? DEFAULT_IMAGE_TYPES);
    const absolute = resolveContextAttachment(ref, cwd);
    if (!absolute) return null;
    const mimeType = EXTENSION_TYPES[extname(absolute).toLowerCase()];
    if (!mimeType || !allowed.has(mimeType)) return null;
    const root = realpathSync(resolve(cwd));
    const canonical = realpathSync(absolute);
    if (!strictlyInside(root, canonical)) return null;
    const linkInfo = lstatSync(absolute);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile() || linkInfo.size <= 0) return null;
    const info = statSync(canonical);
    if (!info.isFile() || info.size <= 0) return null;
    const maxBytes = Math.min(ATTACHMENT_MAX_BYTES, Math.floor((maxImageChars * 3) / 4));
    if (info.size > maxBytes) return null;
    const data = readFileSync(canonical).toString('base64');
    if (!data || data.length > maxImageChars) return null;
    return { data, mimeType };
  } catch {
    return null;
  }
}

function formatContextBlock({ summary, attachmentRefs, imageCapable, budget }) {
  const refs = (Array.isArray(attachmentRefs) ? attachmentRefs : []).filter((ref) => isSafeAttachmentRef(ref));
  const showRefs = !imageCapable && refs.length > 0;
  const rawBody = `${summary ?? ''}${showRefs ? `\nAttachment references (not attached as images): ${refs.join(', ')}` : ''}`;
  if (!rawBody.trim()) return { block: '', bytes: 0, trimmed: false, rawBytes: utf8Bytes(summary ?? '') };
  const open = '<studio_context>\n';
  const close = '\n</studio_context>';
  const wrapperBytes = utf8Bytes(open) + utf8Bytes(close);
  if (budget <= wrapperBytes) return { block: '', bytes: 0, trimmed: true, rawBytes: utf8Bytes(summary ?? '') };
  const room = budget - wrapperBytes;
  const body = clipUtf8(rawBody, room);
  const suffix = body.trimmed ? '\n[context trimmed]' : '';
  const suffixBytes = utf8Bytes(suffix);
  const fitted = body.trimmed && suffixBytes <= room
    ? `${clipUtf8(rawBody, room - suffixBytes).text}${suffix}`
    : body.text;
  const block = `${open}${fitted}${close}`;
  return { block, bytes: utf8Bytes(block), trimmed: body.trimmed, rawBytes: utf8Bytes(summary ?? '') };
}

/**
 * Assemble the actual ACP prompt blocks in the main process after image-capability filtering.
 *
 * Layout is always: one text block (the user's words/reminders first, then the short context summary), then the
 * user's existing images in their order, then at most two context attachment images from the remaining slots. User
 * words and explicit attachments are never trimmed. Context images are skipped on an image-less channel and their
 * project-relative references are included as text instead.
 */
export async function buildContextBlocks({
  text,
  images = [],
  context = null,
  cwd = null,
  imageCapable = false,
  maxExistingImages = PROMPT_IMAGES_MAX,
  maxImageChars = PROMPT_IMAGE_MAX_CHARS,
  maxContextImages = CONTEXT_MAX_IMAGES,
  imageTypes = DEFAULT_IMAGE_TYPES,
  loadAttachment = loadContextAttachmentImage,
} = {}) {
  const baseText = String(text ?? '');
  const allowed = imageTypes instanceof Set ? imageTypes : new Set(imageTypes ?? DEFAULT_IMAGE_TYPES);
  const existing = imageCapable
    ? (Array.isArray(images) ? images : [])
      .map((image) => validImage(image, { imageTypes: allowed, maxImageChars }))
      .filter(Boolean)
      .slice(0, maxExistingImages)
    : [];

  const contextImages = [];
  const refs = (Array.isArray(context?.attachmentRefs) ? context.attachmentRefs : []).filter((ref) => isSafeAttachmentRef(ref));
  const room = Math.max(0, maxExistingImages - existing.length);
  const wanted = imageCapable ? Math.min(Math.max(0, maxContextImages), room) : 0;
  for (const ref of refs) {
    if (contextImages.length >= wanted) break;
    let loaded = null;
    try {
      loaded = await loadAttachment(ref, { cwd, imageTypes: allowed, maxImageChars });
    } catch {
      loaded = null;
    }
    const image = validImage(loaded, { imageTypes: allowed, maxImageChars });
    if (image) contextImages.push(image);
  }

  const incremental = context?.incremental === true;
  const budget = contextBudget(context, { incremental });
  const formatted = formatContextBlock({
    summary: context?.summary ?? '',
    attachmentRefs: refs,
    imageCapable,
    budget,
  });
  const assembled = formatted.block
    ? (baseText ? `${baseText}\n\n${formatted.block}` : formatted.block)
    : baseText;
  const blocks = [
    { type: 'text', text: assembled },
    ...existing.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
    ...contextImages.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
  ];
  return {
    blocks,
    text: assembled,
    imageCount: existing.length + contextImages.length,
    existingImageCount: existing.length,
    contextImageCount: contextImages.length,
    context: {
      included: Boolean(formatted.block),
      bytes: formatted.bytes,
      rawBytes: formatted.rawBytes,
      trimmed: formatted.trimmed || context?.summaryTrimmed === true,
      budget,
      incremental,
      snapshotId: context?.snapshotId ?? null,
      attachmentRefs: refs,
      omitted: Number.isFinite(Number(context?.omitted)) ? Number(context.omitted) : 0,
      deliveryId: context?.deliveryId ?? null,
      requestId: context?.requestId ?? null,
      turnSeq: Number(context?.turnSeq ?? 0) || 0,
      taskId: context?.taskId ?? null,
      turnId: context?.turnId ?? null,
      resetReason: context?.resetReason ?? null,
    },
  };
}

/** Keys allowed in operational logs: IDs, status/error, sizes and durations only. */
const OPERATIONAL_KEYS = Object.freeze([
  'event',
  'deliveryKind',
  'requestId',
  'deliveryId',
  'taskId',
  'snapshotId',
  'turnId',
  'status',
  'ok',
  'error',
  'bytes',
  'summaryBytes',
  'textBytes',
  'imageCount',
  'omitted',
  'durationMs',
  'resetReason',
  'reason',
  'outcome',
  'incremental',
  'committed',
  'duplicate',
]);

function shortText(value, max = 300) {
  return String(value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Whitelist an operational log record. Prompt text, transcripts, image paths and model bodies are never copied.
 * @param {Record<string, unknown>} record
 */
export function sanitizeOperationalRecord(record) {
  const out = { class: 'operational' };
  if (!isRecord(record)) return out;
  for (const key of OPERATIONAL_KEYS) {
    if (!Object.hasOwn(record, key)) continue;
    const value = record[key];
    if (value == null) continue;
    if (key === 'error') {
      out[key] = shortText(value, 300);
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = value;
    } else if (typeof value === 'boolean' || typeof value === 'string') {
      out[key] = typeof value === 'string' ? shortText(value, 120) : value;
    }
  }
  return out;
}

export function formatOperationalLog(record) {
  return `${JSON.stringify(sanitizeOperationalRecord(record))}\n`;
}

/** Append one whitelisted operational record through the existing desktop log callback. */
export function appendOperationalLog(log, record) {
  const clean = sanitizeOperationalRecord(record);
  if (typeof log === 'function') {
    try { log(formatOperationalLog(clean)); } catch { /* logging must never break a send */ }
  }
  return clean;
}

function safeTurnFile(turnId) {
  return String(turnId ?? '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120) || 'turn';
}

/**
 * Write a diagnostic model payload to the existing separate `.film/logs/<turn>.model.jsonl` path. Off by default.
 * Only call this when the person explicitly enabled diagnostics.
 */
export function writeDiagnosticModelPayload({
  projectDir,
  turnId,
  payload,
  diagnostics = false,
} = {}) {
  if (!shouldPersistModelPayload(diagnostics)) return { written: false, reason: 'diagnostics-off' };
  if (typeof projectDir !== 'string' || !projectDir) return { written: false, reason: 'no-project' };
  const dir = join(projectDir, '.film', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${safeTurnFile(turnId)}.model.jsonl`);
  appendFileSync(file, `${JSON.stringify(payload ?? null)}\n`);
  return { written: true, file };
}

function pruneFiles(dir, { now = Date.now(), keepDays, match }) {
  if (typeof dir !== 'string' || !dir || !existsSync(dir)) return 0;
  const cutoff = keepDays * 86_400_000;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (typeof match === 'function' && !match(name)) continue;
    const at = join(dir, name);
    try {
      if (now - statSync(at).mtimeMs > cutoff) {
        rmSync(at, { recursive: true, force: true });
        removed += 1;
      }
    } catch { /* in use or already gone */ }
  }
  return removed;
}

/** Remove model-payload diagnostics older than 7 days (or a caller-provided shorter window). */
export function pruneModelPayloadLogs(dir, { now = Date.now(), keepDays = MODEL_PAYLOAD_LOG_KEEP_DAYS } = {}) {
  return pruneFiles(dir, {
    now,
    keepDays,
    match: (name) => name.endsWith('.model.jsonl') || name.endsWith('.payload.jsonl'),
  });
}

/** Remove operational log files older than 30 days (or a caller-provided shorter window). */
export function pruneOperationalLogs(dir, { now = Date.now(), keepDays = OPERATIONAL_LOG_KEEP_DAYS } = {}) {
  return pruneFiles(dir, {
    now,
    keepDays,
    match: (name) => name.endsWith('.operational.jsonl') || name.endsWith('studio.log'),
  });
}
