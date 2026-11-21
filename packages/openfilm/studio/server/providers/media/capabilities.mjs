// @ts-check
/**
 * Turning a flat MediaModel into the capability snapshot the resolver matches (contract §4.3/§5.3), and turning a
 * verb and its flags into a MediaRequirement.
 *
 * Everything here is a pure function: no keys, no network, no settings, no clock. `match()` returns every hard failure
 * as a diagnostic instead of stopping at the first, so a skipped candidate can say all of why.
 */
import { list, number, text } from '../common.mjs';

/** @typedef {import('./types.mjs').MediaModel} MediaModel */
/** @typedef {import('./types.mjs').ModelCapabilities} ModelCapabilities */
/** @typedef {import('./types.mjs').MediaRequirement} MediaRequirement */
/** @typedef {import('./types.mjs').MediaInput} MediaInput */
/** @typedef {import('./types.mjs').MediaOutput} MediaOutput */
/** @typedef {import('./types.mjs').Capability} Capability */
/** @typedef {import('./types.mjs').RouteDiagnostic} RouteDiagnostic */

/** The capability each verb is routed by: voices are found by what speaks, web pages read by what searches. */
const CAPABILITY_OF = /** @type {Record<string, Capability>} */ ({
  voice: 'tts', 'web-fetch': 'web-search', asr: 'asr', image: 'image', video: 'video', tts: 'tts', music: 'music', sfx: 'sfx',
  cutout: 'cutout', 'image-search': 'image-search', 'video-search': 'video-search', translate: 'translate', 'web-search': 'web-search',
});

/** What a model of each capability makes and takes when it declares nothing else. */
const DEFAULTS = /** @type {Record<Capability, { inputs: MediaInput[], outputs: MediaOutput[] }>} */ ({
  image: { inputs: ['text'], outputs: ['image'] },
  video: { inputs: ['text'], outputs: ['video'] },
  tts: { inputs: ['text'], outputs: ['audio'] },
  music: { inputs: ['text'], outputs: ['audio'] },
  sfx: { inputs: ['text'], outputs: ['audio'] },
  asr: { inputs: ['audio', 'video'], outputs: ['timed-words'] },
  cutout: { inputs: ['image'], outputs: ['image'] },
  'image-search': { inputs: ['text'], outputs: ['urls'] },
  'video-search': { inputs: ['text'], outputs: ['urls'] },
  translate: { inputs: ['lines'], outputs: ['text'] },
  'web-search': { inputs: ['text'], outputs: ['urls'] },
});

/** The least of the numbers that are there.
 * @param {...(number | undefined)} values @returns {number} */
const least = (...values) => /** @type {number} */ (values.reduce((a, b) => (typeof b === 'number' && Number.isFinite(b) ? Math.min(Number(a), b) : a), Infinity));

/**
 * A model's capabilities, read only from `io`, `spec`, `limits` and `features`: explicit `io` wins over what `spec`
 * implies, and a limit given both in `limits` and `spec` is the stricter of the two.
 * @param {MediaModel} model @returns {ModelCapabilities}
 */
export function toCapabilities(model) {
  const capability = /** @type {Capability} */ (model.capability);
  const defaults = DEFAULTS[capability] ?? { inputs: /** @type {MediaInput[]} */ (['text']), outputs: /** @type {MediaOutput[]} */ (['text']) };
  const spec = model.spec ?? {};
  const limits = model.limits ?? {};
  const features = model.features ?? {};

  const explicitInputs = Array.isArray(model.io?.inputs);
  const inputs = new Set(/** @type {MediaInput[]} */ (explicitInputs ? model.io?.inputs : defaults.inputs));
  const explicitOutputs = Array.isArray(model.io?.outputs);
  const outputs = new Set(/** @type {MediaOutput[]} */ (explicitOutputs ? model.io?.outputs : defaults.outputs));
  const featureSet = new Set();

  /** @param {MediaInput} input */
  const needs = (input) => { if (!explicitInputs) inputs.add(input); };
  /** @param {MediaOutput} output */
  const makes = (output) => { if (!explicitOutputs) outputs.add(output); };

  /* spec.refs (or a reference budget in limits): the model is made from pictures */
  if ((spec.refs && spec.refs > 0) || (limits.maxRefs && limits.maxRefs > 0)) {
    needs('image');
    featureSet.add('reference-images');
  }
  /* spec.clip: it takes another clip */
  if (spec.clip) {
    needs('video');
    featureSet.add('reference-videos');
  }
  /* spec.frames: it is made from a first (and maybe last) frame */
  if (spec.frames) {
    needs('image');
    if (spec.frames === true) {
      featureSet.add('first-frame');
      featureSet.add('last-frame');
    } else if (spec.frames === 'first') {
      featureSet.add('first-frame');
    } else if (spec.frames === 'first-required') {
      featureSet.add('first-frame-required');
    }
  }
  /* spec.voice: it takes a recording of whose voice speaks (--voice / --voice-sample) */
  if (spec.voice) {
    needs('voice-sample');
    featureSet.add('voice-clone');
  }
  if (spec.needs === 'audio') {
    needs('audio');
    featureSet.add('audio-input');
  }
  if (spec.needs === 'clip') {
    needs('video');
    featureSet.add('reference-videos');
  }
  if (spec.mask) {
    needs('mask');
    featureSet.add('mask');
  }
  if (spec.markup) {
    needs('markup');
    featureSet.add('markup');
  }
  if (spec.transparent) featureSet.add('transparent');
  for (const format of spec.formats ?? []) featureSet.add(`format:${text(format)}`);

  /* explicit features override what spec implied for the same fact */
  if (features.referenceImages) {
    needs('image');
    featureSet.add('reference-images');
  }
  if (features.referenceVideos) {
    needs('video');
    featureSet.add('reference-videos');
  }
  if (features.firstFrame) {
    needs('image');
    featureSet.delete('first-frame-required');
    featureSet.add(features.firstFrame === 'required' ? 'first-frame-required' : 'first-frame');
  }
  if (features.lastFrame) {
    needs('image');
    featureSet.add('last-frame');
  }
  if (features.audioInput) {
    needs('audio');
    featureSet.add('audio-input');
  }
  if (features.audioOutput) {
    makes('audio');
    featureSet.add('audio-output');
  }
  if (features.voiceClone) {
    needs('voice-sample');
    featureSet.add('voice-clone');
  }
  if (features.dialogue) featureSet.add('dialogue');
  if (features.timedWords) {
    makes('timed-words');
    featureSet.add('timed-words');
  }
  if (features.diarization) featureSet.add('diarization');

  const specMaxSeconds = Array.isArray(spec.seconds) ? spec.seconds[1] : (Array.isArray(spec.only) && spec.only.length ? Math.max(...spec.only) : undefined);
  const maxSeconds = least(limits.maxSeconds, specMaxSeconds);
  const maxRefs = least(limits.maxRefs, spec.refs, typeof features.referenceImages === 'number' ? features.referenceImages : undefined);
  const voices = least(limits.voices, typeof spec.voice === 'number' ? spec.voice : undefined);

  /* firstFrame from spec.frames, unless explicit features said otherwise */
  /** @type {'optional' | 'required' | undefined} */
  let firstFrame = features.firstFrame
    ? (features.firstFrame === 'required' ? 'required' : 'optional')
    : spec.frames === 'first-required' ? 'required' : spec.frames ? 'optional' : undefined;
  let lastFrame = features.lastFrame === true ? true : spec.frames === true ? true : spec.frames === 'first' || spec.frames === 'first-required' ? false : undefined;

  return {
    inputs,
    outputs,
    ...(maxSeconds !== Infinity ? { maxSeconds } : {}),
    ...(maxRefs !== Infinity ? { maxRefs } : {}),
    ...(typeof limits.maxBytes === 'number' ? { maxBytes: limits.maxBytes } : {}),
    ...(typeof limits.maxChars === 'number' ? { maxChars: limits.maxChars } : {}),
    ...(Array.isArray(limits.languages) ? { languages: new Set(limits.languages.map(text)) } : {}),
    ...(voices !== Infinity ? { voices } : {}),
    ...(firstFrame ? { firstFrame } : {}),
    ...(lastFrame !== undefined ? { lastFrame } : {}),
    features: featureSet,
    ...(Array.isArray(spec.ratios) ? { ratios: new Set(spec.ratios.map(text)) } : {}),
    ...(Array.isArray(spec.sizes) ? { resolutions: new Set(spec.sizes.map(text)) } : {}),
    ...(Array.isArray(spec.formats) ? { formats: new Set(spec.formats.map(text)) } : {}),
    ...(Array.isArray(spec.qualities) ? { qualities: new Set(spec.qualities.map(text)) } : {}),
  };
}

/** The verb's routing capability (voice -> tts, web-fetch -> web-search).
 * @param {string} verb @returns {Capability} */
export const capabilityOf = (verb) => /** @type {Record<string, Capability>} */ (CAPABILITY_OF)[verb] ?? /** @type {Capability} */ (verb);

const VIDEO_FILE = /\.(?:mp4|mov|webm|mkv|avi|m4v|mpeg|mpg)$/i;

/**
 * What a run of `verb` with `args` needs from a model (contract §4.5). `audio` and `voice-sample` are different
 * inputs: ASR takes the recording itself, voice cloning takes a sample of a voice.
 * @param {string} verb @param {Record<string, unknown>} [args] @returns {MediaRequirement}
 */
export function requirementOf(verb, args = {}) {
  const capability = capabilityOf(verb);
  const maxCost = text(args['max-cost'] ?? args.maxCost) || undefined;
  const privacy = text(args.privacy) || undefined;
  const quality = text(args.quality) || undefined;
  /** @type {Set<MediaInput>} */
  const inputs = new Set();
  /** @type {MediaOutput} */
  let output;

  if (capability === 'asr') {
    const kind = text(args.input) || (VIDEO_FILE.test(text(args.src)) ? 'video' : 'audio');
    inputs.add(kind === 'video' ? 'video' : 'audio');
    output = 'timed-words';
  } else if (capability === 'cutout') {
    inputs.add('image');
    output = 'image';
  } else if (capability === 'translate') {
    inputs.add('lines');
    output = 'text';
  } else {
    inputs.add('text');
    output = /** @type {MediaOutput} */ (capability === 'image' ? 'image'
      : capability === 'video' ? 'video'
        : capability === 'tts' || capability === 'music' || capability === 'sfx' ? 'audio'
          : 'urls');

    if (capability === 'image') {
      const refs = list(args.ref);
      if (refs.length) {
        inputs.add('image');
      }
      if (args.mask) inputs.add('mask');
      if (args.markup) inputs.add('markup');
    }
    if (capability === 'video') {
      if (args.audio) inputs.add('audio');
      if (args.video) inputs.add('video');
      if (args.voice) inputs.add('voice-sample');
      if (list(args['input-reference']).length || args['first-frame'] || args['last-frame']) inputs.add('image');
    }
    if (capability === 'tts' && args['voice-sample']) inputs.add('voice-sample');
  }

  const refs = capability === 'image' ? list(args.ref).length
    : capability === 'video' ? list(args['input-reference']).length
      : undefined;
  const seconds = capability === 'video' ? number(args.duration) ?? undefined
    : capability === 'music' || capability === 'sfx' ? number(args.sec) ?? undefined
      : capability === 'image' ? number(args.seconds) ?? undefined
        : undefined;
  const chars = capability === 'translate' ? list(args.lines).reduce((n, line) => n + line.length, 0)
    : capability === 'web-search' ? list(args.query).reduce((n, q) => n + q.length, 0)
      : capability === 'tts' || capability === 'image' || capability === 'video' || capability === 'music' || capability === 'sfx'
        || capability === 'image-search' || capability === 'video-search' ? text(args.text ?? args.prompt).length || undefined
        : undefined;
  const voiceArgs = capability === 'tts' ? (Array.isArray(args.voice) ? args.voice : [args.voice]).flatMap((v) => text(v).split('+')).filter(Boolean) : [];
  const format = capability === 'image' ? text(args.format) || undefined : undefined;

  return {
    capability,
    inputs: [...inputs],
    output,
    ...(seconds !== undefined ? { seconds } : {}),
    ...(refs ? { refs } : {}),
    ...(number(args.bytes) != null ? { bytes: /** @type {number} */ (number(args.bytes)) } : {}),
    ...(chars ? { chars } : {}),
    ...(text(args.language) ? { language: text(args.language) } : {}),
    ...(voiceArgs.length > 1 ? { voices: voiceArgs.length } : {}),
    ...(capability === 'image' ? { aspectRatio: text(args.ratio) || undefined } : {}),
    ...(capability === 'video' ? { aspectRatio: text(args['aspect-ratio']) || undefined, resolution: text(args.resolution) || undefined } : {}),
    ...(format ? { format } : {}),
    ...(args.transparent === true ? { transparent: true } : {}),
    ...(args.mask ? { mask: true } : {}),
    ...(args.markup ? { markup: true } : {}),
    ...(maxCost === 'free' || maxCost === 'metered' ? { maxCost } : {}),
    ...(privacy === 'local' || privacy === 'cloud' || privacy === 'either' ? { privacy } : {}),
    ...(quality === 'draft' || quality === 'standard' || quality === 'premium' ? { quality } : {}),
  };
}

/**
 * A diagnostic: what failed, and the four things a person needs (what / why / next / where).
 * @param {RouteDiagnostic['code']} code
 * @param {{ provider?: string, model?: string, detail?: string, next?: string, where?: string }} [fields]
 * @returns {RouteDiagnostic}
 */
export function diagnostic(code, { provider, model, detail = '', next, where } = {}) {
  return { code, ...(provider ? { provider } : {}), ...(model ? { model } : {}), detail, ...(next ? { next } : {}), ...(where ? { where } : {}) };
}

/**
 * Every hard reason `model` cannot serve `req`; [] when it can. Soft preferences (quality, latency) are not here.
 * @param {MediaModel} model @param {ModelCapabilities} caps @param {MediaRequirement} req @returns {RouteDiagnostic[]}
 */
export function match(model, caps, req) {
  /** @type {RouteDiagnostic[]} */
  const reasons = [];
  const fail = (/** @type {RouteDiagnostic['code']} */ code, /** @type {string} */ detail) => reasons.push(diagnostic(code, { model: model.id, detail }));

  for (const input of req.inputs) {
    if (!caps.inputs.has(input)) fail('capability-mismatch', `${model.id} does not take ${input} input.`);
  }
  if (!caps.outputs.has(req.output)) fail('capability-mismatch', `${model.id} does not make ${req.output}.`);

  if (req.seconds != null && caps.maxSeconds != null && req.seconds > caps.maxSeconds) {
    fail('capability-mismatch', `${model.id} makes at most ${caps.maxSeconds} seconds; ${req.seconds} was asked.`);
  }
  if (req.refs != null && caps.maxRefs != null && req.refs > caps.maxRefs) {
    fail('capability-mismatch', `${model.id} takes at most ${caps.maxRefs} reference pictures; ${req.refs} were given.`);
  }
  if (req.bytes != null && caps.maxBytes != null && req.bytes > caps.maxBytes) {
    fail('capability-mismatch', `${model.id} takes at most ${caps.maxBytes} bytes; ${req.bytes} were given.`);
  }
  if (req.chars != null && caps.maxChars != null && req.chars > caps.maxChars) {
    fail('capability-mismatch', `${model.id} takes at most ${caps.maxChars} characters; ${req.chars} were given.`);
  }
  if (req.language && caps.languages && !caps.languages.has(req.language)) {
    fail('capability-mismatch', `${model.id} does not speak ${req.language}.`);
  }
  if (req.voices != null && caps.voices != null && req.voices > caps.voices) {
    fail('capability-mismatch', `${model.id} speaks at most ${caps.voices} voices; ${req.voices} were asked.`);
  }
  if (req.aspectRatio && caps.ratios && !caps.ratios.has(req.aspectRatio)) {
    fail('capability-mismatch', `${model.id} does not make ${req.aspectRatio}.`);
  }
  if (req.resolution && caps.resolutions && !caps.resolutions.has(req.resolution)) {
    fail('capability-mismatch', `${model.id} does not make ${req.resolution}.`);
  }
  if (req.format && caps.formats && !caps.formats.has(req.format)) {
    fail('capability-mismatch', `${model.id} does not make ${req.format}.`);
  }
  if (req.transparent && !caps.features.has('transparent')) fail('capability-mismatch', `${model.id} cannot make a transparent picture.`);
  if (req.mask && !caps.features.has('mask')) fail('capability-mismatch', `${model.id} cannot redraw with a mask.`);
  if (req.markup && !caps.features.has('markup')) fail('capability-mismatch', `${model.id} cannot redraw with markup.`);
  if (req.needsTimedWords && !caps.outputs.has('timed-words')) fail('capability-mismatch', `${model.id} does not give timed words.`);

  const cost = model.cost?.kind ?? 'unknown';
  if (req.maxCost === 'free' && cost !== 'free') {
    fail('cost-exceeded', `${model.id} is ${cost}; this run asks for a free model.`);
  } else if (req.maxCost == null && cost === 'unknown') {
    fail('costUnknown', `${model.id} does not say what it costs; choose it explicitly.`);
  }

  const privacy = model.privacy ?? 'unknown';
  if (req.privacy === 'local' && privacy !== 'local') {
    fail('privacy-violation', `${model.id} is ${privacy}; this run may not leave this computer.`);
  }

  return reasons;
}
