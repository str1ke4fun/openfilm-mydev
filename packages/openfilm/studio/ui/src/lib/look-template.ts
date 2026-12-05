/**
 * A look template as the workbench shows and applies it (SPEC-015): its manifest read from
 * `looks/templates/<slug>/look-template.json`, what it says of itself for a list, and the compiled file at a strength.
 * A manifest is data, not a grade file: it is read and validated by src/color/look, and only its compiled `.ctf` ever
 * goes in a clip's chain.
 *
 * Pure: no requests and no writes; lib/color-files and the plugin's server routes carry the bytes.
 */
import { lookOf } from '../../../../src/color/chain.mjs';
import { lookCtf, lookPath, readLook } from '../../../../src/color/look.mjs';

/** A fitted look's analysis, as the fitter wrote it. */
export interface LookFit {
  deltaE00_p50?: number;
  deltaE00_p95?: number;
  ssim?: number;
  quantileDelta?: { L: number; a: number; b: number };
  wasserstein?: { L: number; a: number; b: number };
  histogram?: { distance: number };
  paired?: boolean;
  residual?: boolean;
}
/** A template's manifest, the fields the workbench reads (the compiler reads all of it). */
export interface LookTemplate {
  version: number;
  slug: string;
  name?: Record<string, string>;
  kind: 'layer' | 'screen';
  space: string;
  tree: { type: string; name?: string; [key: string]: unknown }[];
  strength?: { default?: number; steps?: number[] };
  source?: { type: 'clip' | 'video' | 'picture'; ref?: string; input?: string; seconds?: number[]; width?: number };
  created?: string;
  analysis?: {
    confidence?: number;
    fit?: LookFit;
    warnings?: string[];
    reference?: { paired?: boolean; luma?: { median?: number }; saturation?: { mean?: number } };
    screen?: { exact: boolean; skipped: string[] };
  };
  [key: string]: unknown;
}

/** Where a template's manifest is, from its path from film.html. */
export const templatePath = (slug: string): string => `looks/templates/${slug}/look-template.json`;

/** The template's slug, from the compiled file a chain names (`looks/look-warm-60.ctf` → `warm`); null otherwise. */
export const slugOfLookFile = (url: string): string | null => lookOf(url)?.slug ?? null;

/** A manifest read and checked; throws (Error) with why it is not one. */
export function parseTemplate(text: string): LookTemplate {
  return readLook(text) as LookTemplate;
}

/** A template's title: its English name, else its slug. */
export const titleOf = (look: LookTemplate): string => look.name?.en ?? look.slug;

/** The strength a template applies at unless the person says otherwise, 0–1. */
export const defaultStrength = (look: LookTemplate): number => Math.min(1, Math.max(0, look.strength?.default ?? 1));

/** The file a template compiles to at `strength` (0–1), and its text: what a chain names and the workbench writes. */
export function compiledTemplate(look: LookTemplate, strength: number): { path: string; text: string } {
  const t = Math.min(1, Math.max(0, strength));
  return { path: lookPath(look, { strength: t }), text: lookCtf(look, { strength: t }) };
}

/** How well the fit holds, in one line: paired ΔE00 p95 (display) or unpaired Lab quantile distance. */
export function fitLine(look: LookTemplate): string {
  const fit = look.analysis?.fit;
  if (!fit) return 'not measured';
  if (fit.paired === false) {
    const q = fit.quantileDelta;
    const d = q ? (Math.abs(q.L) + Math.abs(q.a) + Math.abs(q.b)) / 3 : null;
    return d == null ? 'Lab Δ —' : `Lab Δ ${d.toFixed(1)}`;
  }
  return fit.deltaE00_p95 == null ? 'ΔE00 —' : `ΔE00 p95 ${fit.deltaE00_p95.toFixed(1)}`;
}

/** A template's confidence as a whole percent (null: not measured). */
export const confidenceOf = (look: LookTemplate): number | null => (
  typeof look.analysis?.confidence === 'number' ? Math.round(look.analysis.confidence * 100) : null
);

/** What is off about a template, as the list says it: a page that cannot draw it, the fit's misses. */
export function warningsOf(look: LookTemplate): string[] {
  const out = [...(look.analysis?.warnings ?? [])];
  const screen = look.analysis?.screen;
  if (screen && !screen.exact) out.push(`a page cannot draw ${screen.skipped.join(', ')}`);
  return out;
}

/** Whether a clip drawn by a page or a still can take this template: only a screen one. */
export const takesDrawn = (look: LookTemplate): boolean => look.kind === 'screen';
