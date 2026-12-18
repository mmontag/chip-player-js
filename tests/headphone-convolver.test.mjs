import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import HeadphoneConvolver, {
  parseWavPcm,
  computeMixGains,
} from '../src/effects/HeadphoneConvolver.js';
import config from '../src/config/index.js';
import { SettingsSchema } from '../server/schemas.js';

const { BRIR_MODELS } = config;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIR_DIR = path.resolve(__dirname, '../public/brir');

function createTestWav({
  sampleRate = 44100,
  numChannels = 4,
  bitsPerSample = 16,
  audioFormat = 1,
  frames = [[0.5, -0.25, 0.125, -0.75], [-0.5, 0.25, -0.125, 0.75]],
  includeExtraChunk = false,
} = {}) {
  const numFrames = frames.length;
  const bytesPerSample = bitsPerSample / 8;
  const dataSize = numFrames * numChannels * bytesPerSample;
  const extraChunk = includeExtraChunk ? Buffer.from([
    0x4C, 0x49, 0x53, 0x54, // 'LIST'
    0x04, 0x00, 0x00, 0x00, // size 4
    0x49, 0x4E, 0x46, 0x4F, // 'INFO'
  ]) : Buffer.alloc(0);

  const headerSize = 12 + 24 + extraChunk.length + 8;
  const buf = Buffer.alloc(headerSize + dataSize);
  let pos = 0;

  buf.write('RIFF', pos, 'ascii'); pos += 4;
  buf.writeUInt32LE(buf.length - 8, pos); pos += 4;
  buf.write('WAVE', pos, 'ascii'); pos += 4;

  buf.write('fmt ', pos, 'ascii'); pos += 4;
  buf.writeUInt32LE(16, pos); pos += 4;
  buf.writeUInt16LE(audioFormat, pos); pos += 2;
  buf.writeUInt16LE(numChannels, pos); pos += 2;
  buf.writeUInt32LE(sampleRate, pos); pos += 4;
  buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, pos); pos += 4;
  buf.writeUInt16LE(numChannels * bytesPerSample, pos); pos += 2;
  buf.writeUInt16LE(bitsPerSample, pos); pos += 2;

  if (extraChunk.length) {
    extraChunk.copy(buf, pos);
    pos += extraChunk.length;
  }

  buf.write('data', pos, 'ascii'); pos += 4;
  buf.writeUInt32LE(dataSize, pos); pos += 4;

  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const s = frames[i][ch];
      if (audioFormat === 1 && bitsPerSample === 16) {
        buf.writeInt16LE(Math.round(s * 32768), pos);
        pos += 2;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        let v = Math.round(s * 8388608);
        if (v < 0) v += 0x1000000;
        buf[pos] = v & 0xFF;
        buf[pos + 1] = (v >> 8) & 0xFF;
        buf[pos + 2] = (v >> 16) & 0xFF;
        pos += 3;
      } else if (audioFormat === 3 && bitsPerSample === 32) {
        buf.writeFloatLE(s, pos);
        pos += 4;
      }
    }
  }

  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function createMockAudioParam(initialValue = 0) {
  const param = {
    value: initialValue,
    ramps: [],
    cancelScheduledValues() {},
    setValueAtTime(v, t) {
      this.value = v;
      this.ramps.push({ type: 'set', v, t });
    },
    linearRampToValueAtTime(v, t) {
      this.value = v;
      this.ramps.push({ type: 'linear', v, t });
    },
  };
  return param;
}

function createMockAudioNode(type) {
  return {
    type,
    connections: new Set(),
    disconnectedAll: false,
    connect(dest) {
      this.connections.add(dest);
      return dest;
    },
    disconnect(dest) {
      if (dest) {
        this.connections.delete(dest);
      } else {
        this.connections.clear();
        this.disconnectedAll = true;
      }
    },
  };
}

function createMockAudioContext({ sampleRate = 44100, state = 'running' } = {}) {
  const convolvers = [];
  const delays = [];

  const ctx = {
    sampleRate,
    state,
    currentTime: 1.0,
    convolvers,
    delays,
    createGain() {
      const node = createMockAudioNode('gain');
      node.gain = createMockAudioParam(1);
      return node;
    },
    createDelay(maxDelay) {
      const node = createMockAudioNode('delay');
      node.maxDelay = maxDelay;
      node.delayTime = createMockAudioParam(0);
      delays.push(node);
      return node;
    },
    createConvolver() {
      const node = createMockAudioNode('convolver');
      let _normalize = true;
      let _buffer = null;
      node.normalizeAtBufferSet = null;
      Object.defineProperty(node, 'normalize', {
        get() { return _normalize; },
        set(val) { _normalize = Boolean(val); },
      });
      Object.defineProperty(node, 'buffer', {
        get() { return _buffer; },
        set(val) {
          node.normalizeAtBufferSet = _normalize;
          _buffer = val;
        },
      });
      convolvers.push(node);
      return node;
    },
    createBuffer(numChannels, length, sr) {
      const data = Array.from({ length: numChannels }, () => new Float32Array(length));
      return {
        numberOfChannels: numChannels,
        length,
        sampleRate: sr,
        getChannelData(ch) { return data[ch]; },
      };
    },
  };
  return ctx;
}

test('parseWavPcm decodes 4-channel 16-bit PCM WAV and skips extra RIFF chunks', () => {
  const ab = createTestWav({
    sampleRate: 44100,
    numChannels: 4,
    bitsPerSample: 16,
    includeExtraChunk: true,
  });
  const parsed = parseWavPcm(ab);

  assert.equal(parsed.sampleRate, 44100);
  assert.equal(parsed.numChannels, 4);
  assert.equal(parsed.numFrames, 2);
  assert.ok(Math.abs(parsed.channels[0][0] - 0.5) < 1e-4);
  assert.ok(Math.abs(parsed.channels[1][0] - (-0.25)) < 1e-4);
  assert.ok(Math.abs(parsed.channels[2][0] - 0.125) < 1e-4);
  assert.ok(Math.abs(parsed.channels[3][0] - (-0.75)) < 1e-4);
  assert.ok(Math.abs(parsed.channels[3][1] - 0.75) < 1e-4);
});

test('parseWavPcm decodes 24-bit PCM and 32-bit float WAVs', () => {
  const ab24 = createTestWav({ bitsPerSample: 24, audioFormat: 1 });
  const p24 = parseWavPcm(ab24);
  assert.ok(Math.abs(p24.channels[0][0] - 0.5) < 1e-6);
  assert.ok(Math.abs(p24.channels[3][0] - (-0.75)) < 1e-6);

  const ab32 = createTestWav({ bitsPerSample: 32, audioFormat: 3 });
  const p32 = parseWavPcm(ab32);
  assert.ok(Math.abs(p32.channels[1][0] - (-0.25)) < 1e-6);
  assert.ok(Math.abs(p32.channels[2][1] - (-0.125)) < 1e-6);
});

test('parseWavPcm rejects invalid headers and unsupported channel counts', () => {
  assert.throws(() => parseWavPcm(new ArrayBuffer(16)), /Invalid RIFF/);
  const badCh = createTestWav({ numChannels: 3, frames: [[0, 0, 0]] });
  assert.throws(() => parseWavPcm(badCh), /Unsupported WAV channel count/);
});

test('computeMixGains returns exact endpoints, equal-power midpoint, and clamps', () => {
  assert.deepEqual(computeMixGains(0), { dry: 1, wet: 0 });
  assert.deepEqual(computeMixGains(1), { dry: 0, wet: 1 });
  assert.deepEqual(computeMixGains(-5), { dry: 1, wet: 0 });
  assert.deepEqual(computeMixGains(3), { dry: 0, wet: 1 });

  const mid = computeMixGains(0.5);
  assert.ok(Math.abs(mid.dry - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(mid.wet - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(mid.dry ** 2 + mid.wet ** 2 - 1) < 1e-6);
});

test('HeadphoneConvolver stays bypassed by default and loads/caches BRIR models cleanly', async () => {
  const audioCtx = createMockAudioContext({ sampleRate: 44100, state: 'suspended' });
  const wavAb = createTestWav({ sampleRate: 44100, numChannels: 4 });
  let fetchCount = 0;

  const convolver = new HeadphoneConvolver(audioCtx, 'https://chiptune.app', {
    fadeSec: 0,
    fetch: async (url) => {
      fetchCount++;
      assert.equal(url, 'https://chiptune.app/brir/control-room.wav');
      return { ok: true, arrayBuffer: async () => wavAb };
    },
  });

  // Initial state: zero convolvers, dryBypassGain = 1
  assert.equal(audioCtx.convolvers.length, 0);
  assert.equal(convolver.dryBypassGain.gain.value, 1);
  assert.equal(convolver.isCached('none'), true);
  assert.equal(convolver.isCached('control-room'), false);

  // Enable Control Room
  const activated = await convolver.setModel('control-room');
  assert.equal(activated, true);
  assert.equal(fetchCount, 1);
  assert.equal(convolver.isCached('control-room'), true);
  assert.equal(audioCtx.convolvers.length, 1);
  assert.equal(audioCtx.convolvers[0].normalizeAtBufferSet, false);
  assert.equal(audioCtx.convolvers[0].buffer.numberOfChannels, 4);
  assert.equal(convolver.dryBypassGain.gain.value, 0);
  assert.equal(convolver.activeSlot.wetGain.gain.value, 1);
  assert.equal(convolver.activeSlot.dryGain.gain.value, 0);
  assert.equal(convolver.activeSlot.dryDelay.delayTime.value, 0.00146);

  // Adjust wet/dry mix
  convolver.setMix(0.5);
  assert.ok(Math.abs(convolver.activeSlot.dryGain.gain.value - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(convolver.activeSlot.wetGain.gain.value - Math.SQRT1_2) < 1e-6);
  assert.equal(audioCtx.convolvers.length, 1); // no new convolver created

  // Switch back to none: restores bypass and disconnects convolver
  const firstSlot = convolver.activeSlot;
  await convolver.setModel('none');
  assert.equal(convolver.activeSlot, null);
  assert.equal(convolver.dryBypassGain.gain.value, 1);
  assert.equal(firstSlot.disconnected, true);

  // Re-enable Control Room: uses cached buffer (no second fetch)
  await convolver.setModel('control-room');
  assert.equal(fetchCount, 1);
  assert.equal(audioCtx.convolvers.length, 2);

  convolver.dispose();
  assert.equal(convolver.activeSlot, null);
});

test('HeadphoneConvolver discards stale in-flight fetches when switching rapidly', async () => {
  const audioCtx = createMockAudioContext({ sampleRate: 44100, state: 'suspended' });
  const wavAb = createTestWav({ sampleRate: 44100, numChannels: 4 });

  const resolvers = new Map();
  const convolver = new HeadphoneConvolver(audioCtx, '', {
    fadeSec: 0,
    fetch: (url) => new Promise((resolve) => {
      resolvers.set(url, () => resolve({ ok: true, arrayBuffer: async () => wavAb }));
    }),
  });

  const pA = convolver.setModel('control-room');
  const pB = convolver.setModel('auditorium');

  // Resolve B first, then A
  resolvers.get('/brir/auditorium.wav')();
  assert.equal(await pB, true);
  assert.equal(convolver.currentMode, 'auditorium');

  resolvers.get('/brir/control-room.wav')();
  assert.equal(await pA, false);
  assert.equal(convolver.currentMode, 'auditorium');
  assert.equal(audioCtx.convolvers.length, 1);

  convolver.dispose();
});

test('HeadphoneConvolver resamples via OfflineAudioContext when sample rates differ', async () => {
  const audioCtx = createMockAudioContext({ sampleRate: 48000, state: 'suspended' });
  const wavAb = createTestWav({
    sampleRate: 44100,
    numChannels: 4,
    frames: Array.from({ length: 147 }, () => [0.1, 0.2, 0.3, 0.4]),
  });

  let offlineCapture = null;
  class MockOfflineAudioContext {
    constructor(numChannels, length, sampleRate) {
      this.numChannels = numChannels;
      this.length = length;
      this.sampleRate = sampleRate;
      this.destination = { channelInterpretation: 'speakers' };
      offlineCapture = this;
    }
    createBufferSource() {
      return {
        buffer: null,
        connect() {},
        start() {},
      };
    }
    async startRendering() {
      return audioCtx.createBuffer(this.numChannels, this.length, this.sampleRate);
    }
  }

  const convolver = new HeadphoneConvolver(audioCtx, '', {
    fadeSec: 0,
    OfflineAudioContext: MockOfflineAudioContext,
    fetch: async () => ({ ok: true, arrayBuffer: async () => wavAb }),
  });

  await convolver.setModel('control-room');
  assert.ok(offlineCapture, 'OfflineAudioContext should be instantiated');
  assert.equal(offlineCapture.numChannels, 4);
  assert.equal(offlineCapture.sampleRate, 48000);
  assert.equal(offlineCapture.length, 160); // 147 * 48000 / 44100
  assert.equal(offlineCapture.destination.channelInterpretation, 'discrete');
  assert.equal(audioCtx.convolvers[0].buffer.sampleRate, 48000);

  convolver.dispose();
});

test('All bundled public/brir/*.wav files match BRIR_MODELS and acoustic invariants', () => {
  const activeModels = BRIR_MODELS.filter(m => m.file);
  assert.ok(activeModels.length >= 7, 'Expected at least 7 curated BRIR models');

  for (const model of activeModels) {
    const filePath = path.join(BRIR_DIR, model.file);
    assert.ok(fs.existsSync(filePath), `Missing BRIR file: ${model.file}`);

    const raw = fs.readFileSync(filePath);
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const parsed = parseWavPcm(ab);

    assert.equal(parsed.numChannels, 4, `${model.file}: expected 4 channels`);
    assert.equal(parsed.sampleRate, 44100, `${model.file}: expected 44100 Hz`);
    assert.ok(parsed.numFrames >= 44100 * 0.25, `${model.file}: too short`);

    let eLL = 0, eLR = 0, eRL = 0, eRR = 0, peak = 0;
    for (let i = 0; i < parsed.numFrames; i++) {
      const [ll, lr, rl, rr] = [
        parsed.channels[0][i],
        parsed.channels[1][i],
        parsed.channels[2][i],
        parsed.channels[3][i],
      ];
      eLL += ll * ll;
      eLR += lr * lr;
      eRL += rl * rl;
      eRR += rr * rr;
      peak = Math.max(peak, Math.abs(ll), Math.abs(lr), Math.abs(rl), Math.abs(rr));
    }

    const avgRms = 0.5 * (Math.sqrt(eLL + eRL) + Math.sqrt(eLR + eRR));
    assert.ok(Math.abs(avgRms - 0.85) < 0.03, `${model.file}: unexpected RMS gain ${avgRms}`);
    assert.ok(peak < 0.99, `${model.file}: peak ${peak} too close to clipping`);

    // Tail should smoothly fade near zero in the final 1 ms
    const tailSamples = Math.round(parsed.sampleRate * 0.001);
    let tailPeak = 0;
    for (let i = parsed.numFrames - tailSamples; i < parsed.numFrames; i++) {
      for (let ch = 0; ch < 4; ch++) {
        tailPeak = Math.max(tailPeak, Math.abs(parsed.channels[ch][i]));
      }
    }
    assert.ok(tailPeak < 1e-3, `${model.file}: tail peak ${tailPeak} not cleanly faded`);
    assert.ok(model.directDelaySec > 0 && model.directDelaySec < 0.01, `${model.file}: invalid directDelaySec`);
  }
});

test('SettingsSchema validates headphoneMode and headphoneMix defaults and bounds', () => {
  const defaults = SettingsSchema.parse({});
  assert.equal(defaults.headphoneMode, 'none');
  assert.equal(defaults.headphoneMix, 1);

  const valid = SettingsSchema.parse({ headphoneMode: 'control-room', headphoneMix: 0.75 });
  assert.equal(valid.headphoneMode, 'control-room');
  assert.equal(valid.headphoneMix, 0.75);

  assert.throws(() => SettingsSchema.parse({ headphoneMix: -0.1 }));
  assert.throws(() => SettingsSchema.parse({ headphoneMix: 1.5 }));
});
