// Audio capability registration and the cheap card set.
import { probeAudioCapability } from './probe.mjs';
import { loudnessCapability } from './loudness.mjs';
import { silenceCapability } from './silence.mjs';
import { stereoCapability } from './stereo.mjs';
import { hpssCapability } from './hpss.mjs';
import { onsetCapability } from './onset.mjs';
import { tempoCapability } from './tempo.mjs';
import { musicActivityCapability } from './music-activity.mjs';
import { vadCapability } from './vad.mjs';
import { overlapCapability } from './overlap.mjs';
import { energyCurveCapability } from './energy-curve.mjs';
import { beatGridCapability } from './beat-grid.mjs';
import { sectionsCapability } from './sections.mjs';
import { chordsCapability } from './chords.mjs';
import { melodyCapability } from './melody.mjs';
import { stemsCapability } from './stems.mjs';
import { eventsCapability } from './events.mjs';
import { rangeLoudnessCapability } from './range-loudness.mjs';
import { rangeSpeechCapability } from './range-speech.mjs';

/** @type {import('../../registry.mjs').Capability[]} */
export const audioCapabilities = [
  probeAudioCapability,
  loudnessCapability,
  silenceCapability,
  stereoCapability,
  hpssCapability,
  onsetCapability,
  tempoCapability,
  musicActivityCapability,
  vadCapability,
  overlapCapability,
  energyCurveCapability,
  beatGridCapability,
  sectionsCapability,
  chordsCapability,
  melodyCapability,
  stemsCapability,
  eventsCapability,
  rangeLoudnessCapability,
  rangeSpeechCapability,
];

/** Caps that belong to the cheap material card. */
export const audioCardCaps = [
  'probeAudio',
  'loudness',
  'silence',
  'stereo',
  'hpss',
  'onset',
  'tempo',
  'music_activity',
];

/**
 * @param {import('../../registry.mjs').Registry} registry
 */
export function registerAudioCapabilities(registry) {
  for (const cap of audioCapabilities) registry.register(cap);
  return registry;
}
