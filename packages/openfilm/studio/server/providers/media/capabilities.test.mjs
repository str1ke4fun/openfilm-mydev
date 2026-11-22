import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCapabilities, requirementOf, match, diagnostic } from './capabilities.mjs';

const image = (extra = {}) => ({ id: 'image-1', capability: 'image', cost: { kind: 'metered' }, privacy: 'cloud', ...extra });
const video = (extra = {}) => ({ id: 'video-1', capability: 'video', cost: { kind: 'metered' }, privacy: 'cloud', ...extra });
const tts = (extra = {}) => ({ id: 'tts-1', capability: 'tts', cost: { kind: 'metered' }, privacy: 'cloud', ...extra });
const asr = (extra = {}) => ({ id: 'asr-1', capability: 'asr', cost: { kind: 'metered' }, privacy: 'cloud', ...extra });

test('toCapabilities derives reference images, clip, frames, voice and audio need from spec', () => {
  const caps = toCapabilities(video({ spec: { refs: 4, clip: true, frames: true, voice: 2, needs: 'audio', seconds: [1, 8] } }));
  assert.deepEqual([...caps.inputs].sort(), ['audio', 'image', 'text', 'video', 'voice-sample']);
  assert.ok(caps.features.has('reference-images'));
  assert.ok(caps.features.has('reference-videos'));
  assert.ok(caps.features.has('audio-input'));
  assert.equal(caps.maxRefs, 4);
  assert.equal(caps.voices, 2);
  assert.equal(caps.firstFrame, 'optional');
  assert.equal(caps.lastFrame, true);
  assert.equal(caps.maxSeconds, 8);
});

test('spec.frames first and first-required normalize to firstFrame', () => {
  assert.equal(toCapabilities(video({ spec: { frames: 'first' } })).firstFrame, 'optional');
  assert.equal(toCapabilities(video({ spec: { frames: 'first-required' } })).firstFrame, 'required');
  assert.equal(toCapabilities(video({ spec: { frames: 'first' } })).lastFrame, false);
});

test('explicit io wins over spec-derived inputs and outputs', () => {
  const caps = toCapabilities(image({ io: { inputs: ['text'], outputs: ['image'] }, spec: { refs: 4, mask: true } }));
  assert.deepEqual([...caps.inputs], ['text']);
  assert.deepEqual([...caps.outputs], ['image']);
  /* a limit is not an input: it still derives */
  assert.equal(caps.maxRefs, 4);
});

test('limits and spec: the stricter limit wins', () => {
  const caps = toCapabilities(video({ spec: { refs: 4, seconds: [1, 8] }, limits: { maxRefs: 6, maxSeconds: 12 } }));
  assert.equal(caps.maxRefs, 4);
  assert.equal(caps.maxSeconds, 8);
  const other = toCapabilities(video({ spec: { refs: 6, seconds: [1, 12] }, limits: { maxRefs: 4, maxSeconds: 8, maxBytes: 100, maxChars: 50 } }));
  assert.equal(other.maxRefs, 4);
  assert.equal(other.maxSeconds, 8);
  assert.equal(other.maxBytes, 100);
  assert.equal(other.maxChars, 50);
});

test('spec.transparent, mask, markup, formats and features enter the capability set', () => {
  const caps = toCapabilities(image({ spec: { transparent: true, mask: true, markup: true, formats: ['gif', 'svg'] }, features: { audioOutput: true, timedWords: true } }));
  assert.ok(caps.features.has('transparent'));
  assert.ok(caps.features.has('mask'));
  assert.ok(caps.features.has('markup'));
  assert.ok(caps.features.has('format:gif'));
  assert.ok(caps.features.has('format:svg'));
  assert.ok(caps.features.has('audio-output'));
  assert.ok(caps.features.has('timed-words'));
  assert.ok(caps.outputs.has('audio'));
  assert.ok(caps.outputs.has('timed-words'));
});

test('limits.languages become a set and voices stay a number', () => {
  const caps = toCapabilities(tts({ limits: { languages: ['en', 'zh'], voices: 4 } }));
  assert.deepEqual([...caps.languages].sort(), ['en', 'zh']);
  assert.equal(caps.voices, 4);
});

test('requirementOf: video with audio, duration and ratio', () => {
  const req = requirementOf('video', { prompt: 'x', audio: 'a.wav', duration: 8, 'aspect-ratio': '9:16' });
  assert.equal(req.capability, 'video');
  assert.deepEqual([...req.inputs].sort(), ['audio', 'text']);
  assert.equal(req.output, 'video');
  assert.equal(req.seconds, 8);
  assert.equal(req.aspectRatio, '9:16');
});

test('requirementOf: tts voice sample and language', () => {
  const req = requirementOf('tts', { text: 'hi', 'voice-sample': 'v.wav', language: 'zh' });
  assert.equal(req.capability, 'tts');
  assert.deepEqual([...req.inputs].sort(), ['text', 'voice-sample']);
  assert.equal(req.output, 'audio');
  assert.equal(req.language, 'zh');
  assert.equal(req.chars, 2);
});

test('requirementOf: asr from a video asks for video input and timed words', () => {
  const req = requirementOf('asr', { src: 'a.mp4' });
  assert.equal(req.capability, 'asr');
  assert.deepEqual([...req.inputs], ['video']);
  assert.equal(req.output, 'timed-words');
});

test('requirementOf: image references, mask and markup', () => {
  const req = requirementOf('image', { prompt: 'x', ref: ['a.png', 'b.png'], mask: 'm.png', markup: 'u.png' });
  assert.deepEqual([...req.inputs].sort(), ['image', 'markup', 'mask', 'text']);
  assert.equal(req.refs, 2);
  assert.equal(req.mask, true);
  assert.equal(req.markup, true);
});

test('requirementOf normalizes voice and web-fetch to their capability', () => {
  assert.equal(requirementOf('voice', {}).capability, 'tts');
  assert.equal(requirementOf('web-fetch', { url: 'https://x' }).capability, 'web-search');
  assert.equal(requirementOf('web-fetch', { url: 'https://x' }).output, 'urls');
});

test('match reports a reference-image overrun as capability-mismatch', () => {
  const model = image({ limits: { maxRefs: 4 } });
  const req = requirementOf('image', { prompt: 'x', ref: ['1', '2', '3', '4', '5', '6'] });
  const reasons = match(model, toCapabilities(model), req);
  assert.equal(reasons.length, 1);
  assert.equal(reasons[0].code, 'capability-mismatch');
  assert.equal(reasons[0].model, 'image-1');
  assert.match(reasons[0].detail, /6/);
  assert.match(reasons[0].detail, /4/);
});

test('match reports a video overrun in seconds', () => {
  const model = video({ limits: { maxSeconds: 8 } });
  const reasons = match(model, toCapabilities(model), requirementOf('video', { prompt: 'x', duration: 12 }));
  assert.equal(reasons.length, 1);
  assert.equal(reasons[0].code, 'capability-mismatch');
  assert.match(reasons[0].detail, /12/);
});

test('match reports an unsupported TTS language', () => {
  const model = tts({ limits: { languages: ['en'] } });
  const reasons = match(model, toCapabilities(model), requirementOf('tts', { text: 'hi', language: 'zh' }));
  assert.equal(reasons.length, 1);
  assert.equal(reasons[0].code, 'capability-mismatch');
  assert.match(reasons[0].detail, /zh/);
});

test('match accepts audio for ASR and rejects a model without the input', () => {
  const model = asr({ io: { inputs: ['audio'], outputs: ['timed-words'] } });
  assert.deepEqual(match(model, toCapabilities(model), requirementOf('asr', { src: 'a.wav' })), []);
  const videoOnly = asr({ io: { inputs: ['video'], outputs: ['timed-words'] } });
  const reasons = match(videoOnly, toCapabilities(videoOnly), requirementOf('asr', { src: 'a.wav' }));
  assert.equal(reasons.length, 1);
  assert.match(reasons[0].detail, /audio/);
});

test('match returns every hard failure, not just the first', () => {
  const model = tts({ io: { inputs: ['text'], outputs: ['audio'] }, limits: { maxChars: 2, languages: ['en'] } });
  const reasons = match(model, toCapabilities(model), requirementOf('tts', { text: 'hello', language: 'zh' }));
  const codes = reasons.map((r) => r.code);
  assert.ok(codes.includes('capability-mismatch'));
  assert.ok(reasons.some((r) => /characters/.test(r.detail)));
  assert.ok(reasons.some((r) => /language|zh/.test(r.detail)));
  assert.ok(reasons.length >= 2);
});

test('an unknown cost is a hard failure unless the run allows unknown cost', () => {
  const model = image({ cost: undefined });
  const req = requirementOf('image', { prompt: 'x' });
  const reasons = match(model, toCapabilities(model), req);
  assert.equal(reasons.length, 1);
  assert.equal(reasons[0].code, 'costUnknown');

  const free = requirementOf('image', { prompt: 'x', 'max-cost': 'free' });
  const metered = match(image({ cost: { kind: 'metered' } }), toCapabilities(image()), free);
  assert.equal(metered[0].code, 'cost-exceeded');

  assert.deepEqual(match(image({ cost: { kind: 'free' } }), toCapabilities(image({ cost: { kind: 'free' } })), free), []);
});

test('privacy: local rejects a cloud model and an unknown one', () => {
  const req = requirementOf('image', { prompt: 'x', privacy: 'local' });
  for (const privacy of ['cloud', 'unknown']) {
    const model = image({ privacy });
    const reasons = match(model, toCapabilities(model), req);
    assert.equal(reasons.length, 1);
    assert.equal(reasons[0].code, 'privacy-violation');
  }
  const local = image({ privacy: 'local' });
  assert.deepEqual(match(local, toCapabilities(local), req), []);
});

test('privacy: local also rejects a model that says nothing', () => {
  const model = { id: 'x', capability: 'image', cost: { kind: 'free' } };
  const reasons = match(model, toCapabilities(model), requirementOf('image', { prompt: 'x', privacy: 'local' }));
  assert.equal(reasons[0].code, 'privacy-violation');
});

test('diagnostic keeps the four question fields', () => {
  const d = diagnostic('key-missing', { provider: 'p', model: 'm', detail: 'why', next: 'add a key', where: 'Services' });
  assert.deepEqual(d, { code: 'key-missing', provider: 'p', model: 'm', detail: 'why', next: 'add a key', where: 'Services' });
});

test('ASR accepts a video\'s sound as well as an audio file', () => {
  const model = asr();
  const caps = toCapabilities(model);
  assert.deepEqual(match(model, caps, { capability: 'asr', inputs: ['video'], output: 'timed-words' }), []);
  assert.deepEqual(match(model, caps, { capability: 'asr', inputs: ['audio'], output: 'timed-words' }), []);
});
