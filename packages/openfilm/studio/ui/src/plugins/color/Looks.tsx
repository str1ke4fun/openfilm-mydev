/**
 * The looks tab of the color workbench (SPEC-015): the film's look templates, each fitted from a reference (a shot
 * of the film, or a file the person brought) and applied to shots at a strength. The fit and the fidelity check run
 * in the plugin's server code (`plugins/color/server.mjs`); what is written here is what every other change is:
 * files and film.html as one step of the edit's undo (lib/clip-color's lookWrite, lib/color-files).
 *
 * A template's own manifest is data, read from the server's list; only its compiled `.ctf` ever goes in a chain. A
 * page or a still takes only a screen template: a layer template aimed at one is refused with the reason said.
 */
import * as React from 'react';
import { Check, Film, Trash2, Wand2 } from 'lucide-react';
import { pluginApi, toast } from '@/studio';
import { STANDARD } from '@/lib/color-files';
import { lookWrite, type ColorText, type ColorWrite } from '@/lib/clip-color';
import {
  confidenceOf, defaultStrength, fitLine, templatePath, titleOf, warningsOf, type LookTemplate,
} from '@/lib/look-template';
import type { GradedClip } from './ColorDesk';

const server = pluginApi('color');

type Words = (key: string, values?: Record<string, string | number>) => string;
/** A template the server lists: its manifest, or why it is not one. */
interface Row { slug: string; look?: LookTemplate; error?: string }
/** A check's report, as the server worked it out. */
interface Report {
  look: string;
  paired: boolean;
  clips: { clip: string; frames: number; metrics: Record<string, any> }[];
}

/** One clip's line of a check: paired ΔE00, or the unpaired Lab and histogram distances. */
function reportLine(entry: Report['clips'][number], paired: boolean): string {
  const m = entry.metrics;
  if (!paired) {
    const lab = m.lab ? Math.abs((m.lab.reference?.L?.p50 ?? 0) - (m.lab.candidate?.L?.p50 ?? 0)).toFixed(1) : '—';
    return `#${entry.clip}  Lab Δ L ${lab} · histogram ${Number(m.histogram?.distance ?? 0).toFixed(2)}`;
  }
  return `#${entry.clip}  ΔE00 p50 ${Number(m.deltaE00?.p50 ?? 0).toFixed(1)} · p95 ${Number(m.deltaE00?.p95 ?? 0).toFixed(1)} · SSIM ${Number(m.ssim ?? 0).toFixed(3)}`;
}

/** The strength slider: dragging shows the template on the picture, letting go writes it. */
function Strength({ label, value, onPreview, onCommit, onRevert }: {
  label: string; value: number; onPreview: (v: number) => void; onCommit: (v: number) => void; onRevert: () => void;
}) {
  return (
    <label className="flex min-w-0 flex-1 items-center gap-3 text-[11.5px] text-[var(--text-muted)]">
      <span className="shrink-0">{label}</span>
      <input type="range" min={0} max={100} step={1} value={value} aria-label={label}
        onChange={(e) => onPreview(Number(e.target.value))}
        onPointerUp={(e) => onCommit(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e) => { if (e.key !== 'Tab') onCommit(Number((e.target as HTMLInputElement).value)); }}
        onBlur={onRevert}
        className="h-1.5 min-w-0 flex-1 cursor-pointer accent-[var(--accent)]" />
      <span className="w-9 shrink-0 text-right font-mono tabular-nums text-[var(--text)]">{value}%</span>
    </label>
  );
}

/** The looks tab: the film's templates, made, applied, checked and forgotten. */
export function Looks({ words: w, projectId, first, chosen, clips, text, onShow, onRevert, onWrite }: {
  words: Words;
  projectId: string;
  first: GradedClip | null;
  chosen: readonly GradedClip[];
  clips: readonly GradedClip[];
  text: ColorText;
  onShow: (write: ColorWrite) => void;
  onRevert: () => void;
  onWrite: (write: ColorWrite) => void | Promise<unknown>;
}) {
  const [rows, setRows] = React.useState<Row[] | null>(null);
  const [picked, setPicked] = React.useState<string | null>(null);
  const [strength, setStrength] = React.useState<number | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const [report, setReport] = React.useState<Report | null>(null);
  const [name, setName] = React.useState('');
  const [file, setFile] = React.useState('');
  const [kind, setKind] = React.useState<'layer' | 'screen'>('layer');

  const base = `projects/${encodeURIComponent(projectId)}`;
  const load = React.useCallback(async () => {
    const got = await server.get<{ looks: Row[] }>(`${base}/looks`);
    setRows(got.looks);
    setPicked((had) => (had && got.looks.some((r) => r.slug === had) ? had : got.looks[0]?.slug ?? null));
  }, [base]);
  React.useEffect(() => {
    void load().catch((e: unknown) => setNote(e instanceof Error ? e.message : String(e)));
  }, [load]);
  /* a page's or a still's own look is for the screen: a template fitted from it starts that way */
  React.useEffect(() => { if (first && first.kind !== 'video') setKind('screen'); }, [first?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const row = rows?.find((r) => r.slug === picked && r.look) ?? null;
  const look = row?.look ?? null;
  const percent = strength ?? (look ? Math.round(defaultStrength(look) * 100) : 100);
  React.useEffect(() => { setStrength(null); setReport(null); }, [picked]);
  const videos = React.useMemo(() => clips.filter((c) => c.kind === 'video'), [clips]);
  /** Shots an apply would touch: the picked ones (or every video shot); the preview uses those that can take it. */
  const targets = chosen.length ? [...chosen] : videos;
  const drawless = targets.filter((c) => c.kind !== 'video');
  const refused = Boolean(look && look.kind !== 'screen' && drawless.length);

  /* the manifest the server listed stands in for the file a chain would name, for lookWrite's reader */
  const textFor = React.useCallback((p: string): string | null | undefined => {
    if (rows) for (const r of rows) if (r.look && templatePath(r.slug) === p) return JSON.stringify(r.look);
    return text(p);
  }, [rows, text]);

  const writeOf = React.useCallback((slug: string, at: number, to: readonly GradedClip[]): ColorWrite | null => {
    try { return lookWrite(to, textFor, slug, at / 100, STANDARD); } catch { return null; }
  }, [textFor]);

  const apply = (all: boolean, at = percent) => {
    if (!look || busy) return;
    const to = all ? videos : targets;
    if (!to.length) { setNote(w('looksNoVideo')); return; }
    if (!all && refused) { setNote(w('looksDrawnRefused', { clips: drawless.map((c) => `#${c.id}`).join(', ') })); return; }
    const write = writeOf(look.slug, at, to);
    if (!write) { setNote(w('looksNotRead')); return; }
    onWrite(write);
    const left = all ? clips.filter((c) => c.kind !== 'video').length : 0;
    setNote(left ? w('looksAppliedPages', { n: to.length, pages: left }) : w('looksApplied', { n: to.length, strength: at }));
  };

  const preview = (at: number) => {
    setStrength(at);
    if (!look) return;
    const to = targets.filter((c) => c.kind === 'video' || look.kind === 'screen');
    const write = to.length ? writeOf(look.slug, at, to) : null;
    if (write) onShow(write);
  };

  const make = async () => {
    const ref = file.trim() || first?.id;
    if (!ref || busy) return;
    setBusy('make');
    setNote(null);
    try {
      const made = await server.post<{ slug: string; look: LookTemplate; files: { path: string; text: string }[] }>(`${base}/looks`, {
        ref, ...(name.trim() ? { name: name.trim() } : {}), kind,
      });
      /* the template's files are written before the list is read again: the row shows at once */
      await onWrite({ styles: [], files: made.files });
      setName('');
      setFile('');
      await load();
      setPicked(made.slug);
      setNote(w('looksMade', { name: titleOf(made.look) }) + (made.look.analysis?.warnings?.length ? ` — ${made.look.analysis.warnings.join('; ')}` : ''));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally { setBusy(null); }
  };

  const check = async () => {
    if (!look || busy) return;
    const to = targets.filter((c) => c.kind === 'video' || look.kind === 'screen').map((c) => c.id);
    if (!to.length) { setNote(w('looksNoVideo')); return; }
    setBusy('check');
    setNote(null);
    try {
      const got = await server.post<{ report: Report; file: string }>(`${base}/looks/check`, { look: look.slug, clips: to });
      setReport(got.report);
      setNote(w('looksChecked', { file: got.file }));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally { setBusy(null); }
  };

  const remove = async () => {
    if (!look || busy) return;
    setBusy('rm');
    try {
      await server.delete(`${base}/looks/${encodeURIComponent(look.slug)}`);
      setReport(null);
      await load();
      setNote(w('looksRemoved'));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), { error: true });
    } finally { setBusy(null); }
  };

  const field = 'h-7 min-w-0 rounded-[6px] bg-[var(--bg-field)] px-2 text-[11.5px] text-[var(--text)] outline-none placeholder:text-[var(--text-faint)]';
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto px-5 py-3">
      {/* a template from a reference: the shot in hand, or a file of the project */}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Wand2 size={13} className="text-[var(--text-muted)]" />
        <span className="text-[11.5px] text-[var(--text-muted)]">{w('looksFrom')}</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={w('looksName')} aria-label={w('looksName')} className={`${field} w-[110px] font-mono`} />
        <div className="flex gap-0.5">
          {(['layer', 'screen'] as const).map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}
              className={`h-7 rounded-[5px] px-2 text-[11px] transition ${kind === k ? 'bg-[var(--bg-selected)] text-[var(--text)]' : 'text-[var(--text-faint)] hover:text-[var(--text)]'}`}>{w(`looksKind.${k}`)}</button>
          ))}
        </div>
        <button type="button" disabled={!first || busy !== null} onClick={() => { void make(); }}
          className="flex h-7 items-center gap-1 rounded-[6px] bg-[var(--bg-selected)] px-2 text-[11.5px] text-[var(--text)] transition hover:bg-[var(--bg-pressed)] disabled:opacity-40">
          <Film size={12} />{busy === 'make' ? w('working') : w('looksFromShot')}
        </button>
        <input value={file} onChange={(e) => setFile(e.target.value)} placeholder={w('looksFileHint')} aria-label={w('looksFile')} className={`${field} w-[150px]`} />
        <button type="button" disabled={!file.trim() || busy !== null} onClick={() => { void make(); }}
          className="flex h-7 items-center rounded-[6px] bg-[var(--bg-field)] px-2 text-[11.5px] text-[var(--text-muted)] transition hover:text-[var(--text)] disabled:opacity-40">{w('looksFromFile')}</button>
      </div>

      {rows === null ? <p className="text-[11.5px] text-[var(--text-faint)]">{w('looksReading')}</p>
        : rows.length === 0 ? (
          <div className="flex flex-col items-start gap-1 rounded-[8px] border border-dashed border-[var(--border-strong,var(--border))] px-3 py-3">
            <p className="text-[12px] text-[var(--text)]">{w('looksEmpty')}</p>
            <p className="text-[11px] leading-[16px] text-[var(--text-faint)]">{w('looksEmptyTip')}</p>
          </div>
        ) : (
          <div className="grid shrink-0 auto-rows-min grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-2">
            {rows.map((r) => (
              <button key={r.slug} type="button" aria-pressed={picked === r.slug} onClick={() => setPicked(r.slug)}
                className={`flex flex-col gap-1 rounded-[7px] border px-2.5 py-2 text-left transition ${picked === r.slug ? 'border-[var(--accent)] bg-[var(--bg-selected)]' : 'border-[var(--border)] bg-[var(--bg-field)] hover:border-[var(--border-strong,var(--border))]'}`}>
                <span className="flex items-center gap-1.5 text-[12px] text-[var(--text)]">
                  <span className="min-w-0 flex-1 truncate">{r.look ? titleOf(r.look) : r.slug}</span>
                  {r.look ? <span className="shrink-0 rounded bg-black/20 px-1 text-[9.5px] uppercase tracking-wide text-[var(--text-faint)]">{r.look.kind}</span> : null}
                </span>
                {r.error ? <span className="truncate text-[10.5px] text-[var(--warn)]">{r.error}</span>
                  : r.look ? (
                    <span className="flex items-center gap-2 text-[10.5px] text-[var(--text-faint)]">
                      <span className="truncate">{fitLine(r.look)}</span>
                      {confidenceOf(r.look) != null ? <span className="ml-auto shrink-0 font-mono">{confidenceOf(r.look)}%</span> : null}
                    </span>
                  ) : null}
              </button>
            ))}
          </div>
        )}

      {look && row ? (
        <div className="flex shrink-0 flex-col gap-2 rounded-[8px] bg-[var(--bg-field)] px-3 py-2.5">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text)]">{titleOf(look)}</span>
            <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-faint)]">{look.tree.map((n) => n.type).join(' → ')}</span>
          </div>
          <Strength label={w('strength')} value={percent} onPreview={preview} onCommit={(v) => { setStrength(v); apply(false, v); }} onRevert={() => { setStrength(null); onRevert(); }} />
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" disabled={busy !== null || refused} onClick={() => apply(false)}
              className="flex h-7 items-center rounded-[6px] bg-[var(--bg-selected)] px-2.5 text-[11.5px] text-[var(--text)] transition hover:bg-[var(--bg-pressed)] disabled:opacity-40">{w('looksApplyPick', { n: targets.length })}</button>
            <button type="button" disabled={busy !== null || !videos.length} onClick={() => apply(true)}
              className="flex h-7 items-center rounded-[6px] bg-[var(--bg-field)] px-2.5 text-[11.5px] text-[var(--text-muted)] transition hover:text-[var(--text)] disabled:opacity-40">{w('looksApplyAll', { n: videos.length })}</button>
            <button type="button" disabled={busy !== null} onClick={() => { void check(); }}
              className="flex h-7 items-center gap-1 rounded-[6px] bg-[var(--bg-field)] px-2.5 text-[11.5px] text-[var(--text-muted)] transition hover:text-[var(--text)] disabled:opacity-40">
              <Check size={12} />{busy === 'check' ? w('working') : w('looksCheck')}
            </button>
            <span className="flex-1" />
            <button type="button" aria-label={w('looksRemove')} disabled={busy !== null} onClick={() => { void remove(); }}
              className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-40"><Trash2 size={13} /></button>
          </div>
          {fitLine(look) ? <p className="text-[10.5px] text-[var(--text-faint)]">{w('looksFit', { fit: fitLine(look) })}{look.source?.ref ? ` · ${look.source.ref}` : ''}</p> : null}
          {warningsOf(look).map((line) => <p key={line} className="text-[10.5px] leading-[15px] text-[var(--warn)]">! {line}</p>)}
          {report ? (
            <div className="flex flex-col gap-0.5 border-t border-[var(--border)] pt-1.5">
              {report.clips.map((entry) => <p key={entry.clip} className="font-mono text-[10.5px] text-[var(--text-muted)]">{reportLine(entry, report.paired)}</p>)}
            </div>
          ) : null}
        </div>
      ) : null}

      {note ? <p className="shrink-0 text-[10.5px] leading-[15px] text-[var(--text-faint)]">{note}</p> : null}
    </div>
  );
}
