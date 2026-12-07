// G10 fixed truth table (SPEC-016 §10–§10.3). The corpus and its verdicts are RES-019's: 14 clips
// from the project_wingman library, each capability run on its own, the failures sampled frame by
// frame. Numbers are copied from that run and are not re-measured here; changing one is a new
// evaluation, not a code edit. `criteria` records the spec's numeric bar even where RES-019 could
// not produce the number — `measured: null` means the disposition rests on the sampled verdict.

export const GATE_TABLE = {
  version: 1,
  corpus: {
    id: 'res-019-wingman',
    source: 'RES-019',
    date: '2026-11-27',
    clips: 14,
    note: 'each capability run alone; frames sampled where a verdict depended on type or geometry',
  },
  /** @type {{ cap: string, cost: 'S' | 'M' | 'L', disposition: 'expose' | 'candidate' | 'veto', criteria?: { metric: string, threshold: number, measured: number | null }, observed: Record<string, unknown>, reason: string }[]} */
  rows: [
    {
      cap: 'shots',
      cost: 'S',
      disposition: 'expose',
      criteria: { metric: 'boundaryF1At100ms', threshold: 0.85, measured: null },
      observed: { clips: 14, cuts: 29, shots: 43 },
      reason: 'shot boundaries and single-shot clips read correctly; flash cuts carry a flag, so consumers can drop them',
    },
    {
      cap: 'rhythm',
      cost: 'S',
      disposition: 'expose',
      observed: { derivedFrom: 'shots', path: 'usable' },
      reason: 'pure projection of the shot table',
    },
    {
      cap: 'transitions',
      cost: 'M',
      disposition: 'candidate',
      criteria: { metric: 'kindAccuracy', threshold: 0.7, measured: null },
      observed: { events: 29, positionsMatched: 29, kinds: { wipe: 19, dissolve: 6, fade: 2, cut: 2 } },
      reason: 'positions match cuts; sampled hard cuts were called wipe, and durations are untrusted — expose positions only, never the kind',
    },
    {
      cap: 'cadence',
      cost: 'M',
      disposition: 'expose',
      observed: { clips: 14, path: 'usable' },
      reason: 'duplicate ratio and effective fps read cleanly; a cross-check for motion, not a conclusion on its own',
    },
    {
      cap: 'motion',
      cost: 'M',
      disposition: 'expose',
      criteria: { metric: 'movementAgreement', threshold: 0.7, measured: null },
      observed: { shots: 43, static: 14, handheld: 17, pan: 5, pushIn: 4, pullOut: 1, failed: 2 },
      reason: 'raw zoom/pan quantities are usable; labels are conservative and slow pushes can read static',
    },
    {
      cap: 'kenburns',
      cost: 'M',
      disposition: 'expose',
      observed: { shots: 43, rigidHits: 1 },
      reason: 'few hits, but the ones it names are rigid fits; no false positive seen in the sample',
    },
    {
      cap: 'composition',
      cost: 'M',
      disposition: 'veto',
      observed: { shotScale: 'missing: no face provider', letterboxHits: 2, sampledFalsePositives: 2 },
      reason: 'letterbox fired on two sampled hard cuts and both were false, and shot scale is missing without a face provider',
    },
    {
      cap: 'overlays',
      cost: 'S',
      disposition: 'candidate',
      observed: { clipsWithTracks: 4, confirmed: 1, falsePositives: 3, confirmedNote: 'wide track on the 可灵AI watermark' },
      reason: 'one true watermark against three false tracks; usable as a candidate only, and never without a size gate',
    },
    {
      cap: 'embeddedAssets',
      cost: 'M',
      disposition: 'veto',
      observed: { outputs: 1, inheritedFromOverlayFalsePositive: true },
      reason: 'its only output came from an overlay false positive; without OCR it cannot tell a picture-in-picture from a stable background',
    },
    {
      cap: 'ocr',
      cost: 'L',
      disposition: 'veto',
      observed: { status: 'unsupported', warning: 'no-ocr-provider' },
      reason: 'no OCR provider in the host; even embedded subtitles are unreadable, so the capability has no evidence to return',
    },
    {
      cap: 'packaging',
      cost: 'S',
      disposition: 'veto',
      observed: { status: 'unsupported', warning: 'no-ocr-provider' },
      reason: 'depends on OCR; with no provider it cannot separate subtitles, player chrome and a channel logo',
    },
    {
      cap: 'sections',
      cost: 'M',
      disposition: 'veto',
      observed: { tracks: 2, boundariesPerTrack: 1, boundarySeconds: [237, 318] },
      reason: 'both 240 s+ tracks returned only the closing fade (237 s, 318 s); no verse/chorus structure to expose',
    },
    {
      cap: 'beatGrid',
      cost: 'S',
      disposition: 'expose',
      criteria: { metric: 'pValue', threshold: 0.05, measured: 0.005 },
      observed: { bpm: [170.2, 152.6], beats: '683/819', note: 'octave ambiguity' },
      reason: 'beats pass the permutation test; BPM can be an octave off, so consumers should carry candidates',
    },
  ],
};
