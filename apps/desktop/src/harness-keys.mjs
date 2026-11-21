/**
 * The API keys OpenFilm keeps for harness providers: sealed with the app's `seal`/`unseal` (the system keychain),
 * never written in the clear, and only ever shown as their last four characters. A key is stored per harness and
 * provider (`deepseek:company-fatfish`), so one provider's key is one key whichever harness asks for it.
 *
 * Reads no Electron module, so `node --test` can use it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { redact } from './harness-profile.mjs';

const KEY = (harness, providerId) => `${harness}:${providerId}`;

/**
 * @param {{ file: string, seal: (text: string) => Buffer, unseal: (data: Buffer) => string,
 *           readFile?: typeof readFileSync, writeFile?: typeof writeFileSync, rename?: typeof renameSync,
 *           mkdir?: typeof mkdirSync }} options
 */
export function harnessKeys({ file, seal, unseal, readFile = readFileSync, writeFile = writeFileSync, rename = renameSync, mkdir = mkdirSync }) {
  /** The sealed entries, as kept: `{ "deepseek:provider": "<base64 sealed>" }`. A broken file is empty, not fatal. */
  function entries() {
    try {
      const parsed = JSON.parse(readFile(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string' && value));
    } catch {
      return {};
    }
  }

  function write(next) {
    mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    rename(tmp, file);
  }

  function plain(sealed) {
    try {
      const text = unseal(Buffer.from(sealed, 'base64'));
      return typeof text === 'string' ? text : String(text);
    } catch {
      return null;
    }
  }

  return {
    /** Store a key; an empty one clears it. Returns the last four characters, never the key. */
    set(harness, providerId, key) {
      const name = KEY(harness, providerId);
      const kept = entries();
      const value = typeof key === 'string' ? key.trim() : '';
      if (!value) {
        delete kept[name];
        write(kept);
        return { ok: true, last4: null };
      }
      kept[name] = seal(value).toString('base64');
      write(kept);
      return { ok: true, last4: value.slice(-4) };
    },

    /** The key in the clear, for injecting into a child process's environment only. */
    get(harness, providerId) {
      const sealed = entries()[KEY(harness, providerId)];
      return sealed ? plain(sealed) : null;
    },

    last4(harness, providerId) {
      const key = this.get(harness, providerId);
      return key ? key.slice(-4) : null;
    },

    /** Every key of one harness, in the clear, by provider id. */
    harness(harness) {
      const out = {};
      for (const [name, sealed] of Object.entries(entries())) {
        const [owner, ...rest] = name.split(':');
        if (owner !== harness) continue;
        const key = plain(sealed);
        if (key) out[rest.join(':')] = key;
      }
      return out;
    },

    /** Text for a log or a diagnostic, with every key this store knows about taken out. */
    redactAll(text) {
      let out = String(text ?? '');
      const values = Object.entries(entries()).map(([, sealed]) => plain(sealed)).filter(Boolean).sort((a, b) => b.length - a.length);
      for (const value of values) out = out.split(value).join('[redacted]');
      return redact(out);
    },
  };
}
