import { BRIR_MODELS, DEFAULT_HEADPHONE_MIX, DEFAULT_HEADPHONE_MODE } from '../config/index.js';

const DEFAULT_FADE_SEC = 0.04;
const DEFAULT_MIX_RAMP_SEC = 0.02;
const MAX_DELAY_SEC = 0.05;

function readAscii(view, offset, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

/**
 * Pure-JS RIFF/WAVE PCM parser for 1-, 2-, or 4-channel impulse responses.
 * Supports 16-bit PCM, 24-bit PCM, and 32-bit IEEE float WAVs without relying
 * on browser decodeAudioData() 4-channel container quirks (notably in Safari).
 *
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{ sampleRate: number, numChannels: number, numFrames: number, channels: Float32Array[] }}
 */
export function parseWavPcm(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 44 || readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new Error('Invalid RIFF/WAVE file');
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= arrayBuffer.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ') {
      audioFormat = view.getUint16(bodyStart, true);
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, arrayBuffer.byteLength - bodyStart);
    }

    offset = bodyStart + chunkSize + (chunkSize & 1);
  }

  if (dataOffset < 0 || !numChannels || !sampleRate) {
    throw new Error('WAV missing required fmt or data chunk');
  }
  if (numChannels !== 1 && numChannels !== 2 && numChannels !== 4) {
    throw new Error(`Unsupported WAV channel count: ${numChannels}`);
  }

  const isPcm16 = audioFormat === 1 && bitsPerSample === 16;
  const isPcm24 = audioFormat === 1 && bitsPerSample === 24;
  const isFloat32 = audioFormat === 3 && bitsPerSample === 32;
  if (!isPcm16 && !isPcm24 && !isFloat32) {
    throw new Error(`Unsupported WAV format=${audioFormat} bitsPerSample=${bitsPerSample}`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const numFrames = Math.floor(dataSize / (numChannels * bytesPerSample));
  const channels = Array.from({ length: numChannels }, () => new Float32Array(numFrames));

  let pos = dataOffset;
  if (isPcm16) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getInt16(pos, true) / 32768;
        pos += 2;
      }
    }
  } else if (isPcm24) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const b0 = view.getUint8(pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(pos + 2);
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val -= 0x1000000;
        channels[ch][i] = val / 8388608;
        pos += 3;
      }
    }
  } else {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getFloat32(pos, true);
        pos += 4;
      }
    }
  }

  return { sampleRate, numChannels, numFrames, channels };
}

/**
 * Computes equal-power Dry/Wet gain pair for a mix value in [0, 1].
 *
 * @param {number} mix - 0 = 100% dry, 1 = 100% wet
 * @returns {{ dry: number, wet: number }}
 */
export function computeMixGains(mix) {
  const m = Math.max(0, Math.min(1, Number.isFinite(mix) ? mix : DEFAULT_HEADPHONE_MIX));
  if (m === 0) return { dry: 1, wet: 0 };
  if (m === 1) return { dry: 0, wet: 1 };
  return {
    dry: Math.cos(m * Math.PI * 0.5),
    wet: Math.sin(m * Math.PI * 0.5),
  };
}

/**
 * Creates a Web Audio AudioBuffer from parsed WAV PCM channels, resampling to
 * audioCtx.sampleRate via OfflineAudioContext when rates differ.
 */
async function buildAudioBuffer(audioCtx, parsed, OfflineAudioContextCtor) {
  const { sampleRate, numChannels, numFrames, channels } = parsed;
  const sourceBuffer = audioCtx.createBuffer(numChannels, numFrames, sampleRate);
  for (let ch = 0; ch < numChannels; ch++) {
    sourceBuffer.getChannelData(ch).set(channels[ch]);
  }

  if (sampleRate === audioCtx.sampleRate) {
    return sourceBuffer;
  }

  const OfflineCtx = OfflineAudioContextCtor
    || (typeof window !== 'undefined' && (window.OfflineAudioContext || window.webkitOfflineAudioContext))
    || globalThis.OfflineAudioContext;

  const targetFrames = Math.max(1, Math.round(numFrames * audioCtx.sampleRate / sampleRate));
  const offlineCtx = new OfflineCtx(numChannels, targetFrames, audioCtx.sampleRate);
  offlineCtx.destination.channelInterpretation = 'discrete';

  const source = offlineCtx.createBufferSource();
  source.buffer = sourceBuffer;
  source.connect(offlineCtx.destination);
  source.start(0);

  return offlineCtx.startRendering();
}

/**
 * True-stereo 4-channel BRIR convolver with glitch-free crossfading,
 * time-aligned Wet/Dry mix, lazy fetching/caching, and zero-overhead bypass.
 */
export default class HeadphoneConvolver {
  constructor(audioCtx, baseUrl = '', options = {}) {
    this.audioCtx = audioCtx;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.models = options.models || BRIR_MODELS;
    this.fetchFn = options.fetch || ((...args) => fetch(...args));
    this.OfflineAudioContextCtor = options.OfflineAudioContext || null;
    this.fadeSec = options.fadeSec ?? DEFAULT_FADE_SEC;
    this.mixRampSec = options.mixRampSec ?? DEFAULT_MIX_RAMP_SEC;

    this.input = audioCtx.createGain();
    this.output = audioCtx.createGain();
    this.dryBypassGain = audioCtx.createGain();
    this.dryBypassGain.gain.value = 1;

    this.input.connect(this.dryBypassGain);
    this.dryBypassGain.connect(this.output);

    this.currentMode = DEFAULT_HEADPHONE_MODE;
    this.mix = DEFAULT_HEADPHONE_MIX;
    this.activeSlot = null;
    this.bufferCache = new Map();
    this.pendingFetches = new Map();
    this.cleanupTimers = new Map();
    this.requestId = 0;
    this.disposed = false;
  }

  _findModel(modelId) {
    return this.models.find(m => m.value === modelId) || null;
  }

  isCached(modelId) {
    const model = this._findModel(modelId);
    return !model || !model.file || this.bufferCache.has(model.value);
  }

  async _loadBuffer(model) {
    if (this.bufferCache.has(model.value)) {
      return this.bufferCache.get(model.value);
    }
    if (this.pendingFetches.has(model.value)) {
      return this.pendingFetches.get(model.value);
    }

    const url = `${this.baseUrl}/brir/${model.file}`;
    const promise = (async () => {
      const response = await this.fetchFn(url);
      if (!response.ok) {
        throw new Error(`Failed to load BRIR "${model.label}" (HTTP ${response.status})`);
      }
      const arrayBuffer = await response.arrayBuffer();
      const parsed = parseWavPcm(arrayBuffer);
      const buffer = await buildAudioBuffer(this.audioCtx, parsed, this.OfflineAudioContextCtor);
      this.bufferCache.set(model.value, buffer);
      return buffer;
    })().finally(() => {
      this.pendingFetches.delete(model.value);
    });

    this.pendingFetches.set(model.value, promise);
    return promise;
  }

  _rampParam(param, targetValue, durationSec) {
    if (this.audioCtx.state === 'running' && durationSec > 0) {
      const now = this.audioCtx.currentTime;
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      param.linearRampToValueAtTime(targetValue, now + durationSec);
    } else {
      param.cancelScheduledValues(0);
      param.value = targetValue;
    }
  }

  _disconnectSlot(slot) {
    if (!slot || slot.disconnected) return;
    slot.disconnected = true;
    this.input.disconnect(slot.convolver);
    this.input.disconnect(slot.dryDelay);
    slot.convolver.disconnect();
    slot.wetGain.disconnect();
    slot.dryDelay.disconnect();
    slot.dryGain.disconnect();
  }

  _fadeOutAndDisconnectSlot(slot) {
    if (!slot) return;
    if (this.audioCtx.state === 'running' && this.fadeSec > 0) {
      this._rampParam(slot.wetGain.gain, 0, this.fadeSec);
      this._rampParam(slot.dryGain.gain, 0, this.fadeSec);
      const timer = setTimeout(() => {
        this.cleanupTimers.delete(timer);
        this._disconnectSlot(slot);
      }, Math.ceil((this.fadeSec + 0.03) * 1000));
      this.cleanupTimers.set(timer, slot);
    } else {
      this._disconnectSlot(slot);
    }
  }

  _activateBypass() {
    const prevSlot = this.activeSlot;
    this.activeSlot = null;
    this.currentMode = DEFAULT_HEADPHONE_MODE;
    this._rampParam(this.dryBypassGain.gain, 1, this.fadeSec);
    this._fadeOutAndDisconnectSlot(prevSlot);
  }

  _activateSlot(model, buffer) {
    const prevSlot = this.activeSlot;
    const convolver = this.audioCtx.createConvolver();
    convolver.normalize = false; // Must be set before assigning buffer
    convolver.buffer = buffer;

    const wetGain = this.audioCtx.createGain();
    const dryDelay = this.audioCtx.createDelay(MAX_DELAY_SEC);
    dryDelay.delayTime.value = Math.max(0, Math.min(MAX_DELAY_SEC, model.directDelaySec || 0));
    const dryGain = this.audioCtx.createGain();

    const { dry, wet } = computeMixGains(this.mix);
    if (this.audioCtx.state === 'running' && this.fadeSec > 0) {
      wetGain.gain.value = 0;
      dryGain.gain.value = 0;
    } else {
      wetGain.gain.value = wet;
      dryGain.gain.value = dry;
    }

    this.input.connect(convolver);
    convolver.connect(wetGain);
    wetGain.connect(this.output);

    this.input.connect(dryDelay);
    dryDelay.connect(dryGain);
    dryGain.connect(this.output);

    this._rampParam(wetGain.gain, wet, this.fadeSec);
    this._rampParam(dryGain.gain, dry, this.fadeSec);
    this._rampParam(this.dryBypassGain.gain, 0, this.fadeSec);
    this._fadeOutAndDisconnectSlot(prevSlot);

    this.activeSlot = {
      modelId: model.value,
      convolver,
      wetGain,
      dryDelay,
      dryGain,
      disconnected: false,
    };
    this.currentMode = model.value;
  }

  async setModel(modelId) {
    if (this.disposed) return false;
    const reqId = ++this.requestId;
    const model = this._findModel(modelId);

    if (!model || !model.file) {
      if (this.currentMode !== DEFAULT_HEADPHONE_MODE || this.activeSlot) {
        this._activateBypass();
      }
      return false;
    }

    if (this.currentMode === model.value && this.activeSlot) {
      return true;
    }

    const buffer = await this._loadBuffer(model);
    if (this.disposed || reqId !== this.requestId) {
      return false;
    }

    this._activateSlot(model, buffer);
    return true;
  }

  setMix(mix) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(mix) ? mix : DEFAULT_HEADPHONE_MIX));
    this.mix = clamped;
    if (this.activeSlot) {
      const { dry, wet } = computeMixGains(clamped);
      this._rampParam(this.activeSlot.dryGain.gain, dry, this.mixRampSec);
      this._rampParam(this.activeSlot.wetGain.gain, wet, this.mixRampSec);
    }
  }

  dispose() {
    this.disposed = true;
    this.requestId++;
    for (const [timer, slot] of this.cleanupTimers) {
      clearTimeout(timer);
      this._disconnectSlot(slot);
    }
    this.cleanupTimers.clear();
    this._disconnectSlot(this.activeSlot);
    this.activeSlot = null;
    this.input.disconnect();
    this.dryBypassGain.disconnect();
    this.output.disconnect();
  }
}
