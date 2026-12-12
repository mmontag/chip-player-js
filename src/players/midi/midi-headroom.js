import MIDIEvents from './MIDIEvents';

// Calibrated against FluidLite's synth.gain = 0.5, SF2 concave velocity/CC7 curves,
// and the -3.0 dBFS peak guard ceiling. Normal well-mixed GM MIDIs (p99 drive ~0.1–2.0)
// start at 1.0 (untouched), while overdriven / unison-stacked MIDIs (e.g. Motorola C350
// Minuet ~6.8, Violin Concerto ~5.0) start pre-attenuated from sample 0.
export const DRIVE_KNEE = 2.2;
export const MIN_PREDICTED_GAIN = 0.2; // -14 dB floor for predictive layer
export const MAX_ACTIVE_GAIN = 0.95;   // Ignore negligible attenuation (> 0.95x / < 0.45 dB)

const SAMPLE_INTERVAL_MS = 50;
const MAX_STACK_PER_KEY = 16;

/**
 * Estimates a safe initial linear gain multiplier in [MIN_PREDICTED_GAIN, 1.0]
 * for a parsed MIDI event list in a single O(N) pass (< 1 ms).
 *
 * Models FluidLite's SF2 concave gain curve: amp ≈ (vel/127)^2 * (cc7/127)^2 * (cc11/127)^2.
 * Simultaneous voices sharing the same melodic pitch sum coherently (capturing doubled/unison
 * channel stacking), while distinct pitches and drums (channel 9) sum in quadrature (RMS).
 *
 * @param {Array<object>} events - Parsed MIDIEvents list from MIDIFile.getEvents()
 * @returns {{ gain: number, peakDrive: number, p99Drive: number, maxVoices: number }}
 */
export function estimateMidiInitialGain(events) {
  if (!events || events.length === 0) {
    return { gain: 1.0, peakDrive: 0, p99Drive: 0, maxVoices: 0 };
  }

  const chVol = new Float32Array(16).fill(100 / 127);
  const chExpr = new Float32Array(16).fill(1.0);
  // key = (channel << 7) | pitch -> Array<number> of (vel / 127)^2
  const active = new Map();
  const pitchSums = new Map();
  const samples = [];

  let peakDrive = 0;
  let maxVoices = 0;
  let lastSampleTime = -SAMPLE_INTERVAL_MS;

  function computeInstantDrive() {
    pitchSums.clear();
    let totalVoices = 0;
    for (const [key, vels] of active.entries()) {
      const ch = key >> 7;
      const pitch = key & 0x7f;
      const chGain = chVol[ch] * chVol[ch] * chExpr[ch] * chExpr[ch];
      const pKey = ch === 9 ? (128 + pitch) : pitch;
      let acc = pitchSums.get(pKey) || 0;
      for (let i = 0; i < vels.length; i++) {
        totalVoices++;
        acc += vels[i] * chGain;
      }
      pitchSums.set(pKey, acc);
    }
    let sumSq = 0;
    for (const a of pitchSums.values()) {
      sumSq += a * a;
    }
    return { drive: Math.sqrt(sumSq), voices: totalVoices };
  }

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.type !== MIDIEvents.EVENT_MIDI) continue;

    if (e.subtype === MIDIEvents.EVENT_MIDI_CONTROLLER) {
      if (e.param1 === 7) {
        chVol[e.channel] = e.param2 / 127;
      } else if (e.param1 === 11) {
        chExpr[e.channel] = e.param2 / 127;
      } else if (e.param1 === 120 || e.param1 === 123) {
        for (const k of active.keys()) {
          if ((k >> 7) === e.channel) active.delete(k);
        }
      }
    } else if (e.subtype === MIDIEvents.EVENT_MIDI_NOTE_ON && e.param2 > 0) {
      const key = (e.channel << 7) | (e.param1 & 0x7f);
      const velNorm = e.param2 / 127;
      const amp = velNorm * velNorm;
      let arr = active.get(key);
      if (!arr) {
        arr = [];
        active.set(key, arr);
      }
      if (arr.length < MAX_STACK_PER_KEY) {
        arr.push(amp);
      }

      const { drive, voices } = computeInstantDrive();
      if (drive > peakDrive) peakDrive = drive;
      if (voices > maxVoices) maxVoices = voices;
      if (e.playTime - lastSampleTime >= SAMPLE_INTERVAL_MS) {
        samples.push(drive);
        lastSampleTime = e.playTime;
      }
    } else if (
      e.subtype === MIDIEvents.EVENT_MIDI_NOTE_OFF ||
      (e.subtype === MIDIEvents.EVENT_MIDI_NOTE_ON && e.param2 === 0)
    ) {
      const key = (e.channel << 7) | (e.param1 & 0x7f);
      const arr = active.get(key);
      if (arr && arr.length > 0) {
        arr.shift();
        if (arr.length === 0) active.delete(key);
      }
    }
  }

  samples.sort((a, b) => a - b);
  const p99Drive = samples.length > 0 ? samples[Math.floor(samples.length * 0.99)] : 0;
  const effectiveDrive = Math.max(p99Drive, peakDrive * 0.85);
  const rawGain = effectiveDrive > DRIVE_KNEE
    ? Math.max(MIN_PREDICTED_GAIN, DRIVE_KNEE / effectiveDrive)
    : 1.0;
  const gain = rawGain > MAX_ACTIVE_GAIN ? 1.0 : rawGain;

  return { gain, peakDrive, p99Drive, maxVoices };
}
