// The G10 consumption gate (SPEC-016 §10.3): a capability that failed its fixed real-corpus bar is
// not exposed. Pure — the table is data, and the gate never re-measures. Caps outside the table are
// not the gate's business and pass.
import { GATE_TABLE } from './eval/truth-table.mjs';

/**
 * The table split by disposition. `candidate` rows may be probed explicitly but must not reach a
 * card or an LLM tool list; `veto` rows may not run at all.
 * @param {typeof GATE_TABLE} [table]
 */
export function gateCaps(table = GATE_TABLE) {
  const pick = (/** @type {string} */ disposition) => table.rows.filter((row) => row.disposition === disposition);
  return {
    version: table.version,
    corpus: table.corpus,
    exposed: pick('expose'),
    candidates: pick('candidate'),
    vetoed: pick('veto'),
  };
}

/**
 * Why a capability may not run, or null when it may. The text is what the CLI prints and the host
 * throws, so it names the capability, the corpus and the measured reason.
 * @param {string} cap
 * @param {typeof GATE_TABLE} [table]
 * @returns {string | null}
 */
export function refusalFor(cap, table = GATE_TABLE) {
  const row = table.rows.find((entry) => entry.cap === cap);
  if (!row || row.disposition !== 'veto') return null;
  return `${cap} is vetoed by the G10 real-corpus gate (${table.corpus.source}, ${table.corpus.id}): ${row.reason}`;
}
