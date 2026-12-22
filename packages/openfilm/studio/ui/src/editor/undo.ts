/**
 * Undo by clip id: the edit that takes the film after an edit back to the film before it, for what that edit touched.
 * The implementation moved to studio/server/ops-inverse.mjs (SPEC-024 §5.8) so the editor and the controlled edit
 * service share one inverse; this module keeps the editor's import name and type signature.
 */
import type { Film, Op } from '../api';
import { inverse as inverseOps } from '../../../server/ops-inverse.mjs';

/** The edit that takes `after` back to `before`, for the clips and tracks `ops` touched. */
export function inverse(before: Film, after: Film, ops: Op[]): Op[] {
  return inverseOps(before as never, after as never, ops as never) as Op[];
}
