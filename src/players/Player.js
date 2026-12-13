import EventEmitter from 'events';
import axios from 'redaxios';
import { getMetadataUrlForFilepath } from '../util';
//
// Player can be viewed as a state machine with
// 3 states (playing, paused, stopped) and 5 transitions
// (open, pause, unpause, seek, stop).
// If the player has reached end of the song,
// it is in the terminal "stopped" state and is
// no longer playable:
//                         ╭– (seek) –╮
//                         ^          v
//  ┌─ ─ ─ ─ ─┐         ┌─────────────────┐            ┌─────────┐
//  │ stopped │–(open)–>│     playing     │––(stop)–––>│ stopped │
//  └ ─ ─ ─ ─ ┘         └─────────────────┘            └─────────┘
//                        | ┌────────┐ ^
//                (pause) ╰>│ paused │–╯ (unpause)
//                          └────────┘
//
// "stopped" is synonymous with closed/empty.
//
export default class Player extends EventEmitter {
  /**
   * @param {object} core - Emscripten module
   * @param {number} sampleRate - Audio sample rate
   * @param {number} [bufferSize=2048] - Audio buffer size
   * @param {boolean} [debug=false] - Enable debug logging
   */
  constructor(core, sampleRate, bufferSize=2048, debug=false) {
    super();

    this.playerKey = null; // Should be overridden by subclasses
    this.core = core;
    this.paused = true;
    this.stopped = true;
    this.pendingLoad = null;
    this.songUrl = null;
    this.catalogMeta = {};
    this.catalogMetaPromise = null;
    this.fileExtensions = [];
    this.metadata = null;
    this.sampleRate = sampleRate;
    this.bufferSize = bufferSize;
    this.debug = debug;
    this.timeCount = 0;
    this.renderTime = 0;
    this.perfLoggingInterval = 100;
    this.paramDefs = [];
    this.params = {};
    this.infoTexts = [];
    this.looping = false; // infinite looping mode (vs. normal mode where it stops at end of song)
    this.silenceDuration = -1;
    this.silenceSamplesRemaining = 0;
    this.trailingSilenceSamples = 0;
    this.durationMs = 0;
    this.hostFade = false;
    this.fading = false;
    this.fadeStartMs = null;
    this.fadeDurationMs = 5000;
    this.seekTargetMs = null;
  }

  /**
   * Copies data to the Emscripten heap.
   * Useful for loading files.
   *
   * @param {ArrayBuffer} data
   * @return {number} - A pointer to the allocated memory.
   */
  copyToHeap(data) {
    const dataPtr = this.core._malloc(data.byteLength);
    this.core.HEAPU8.set(data, dataPtr);
    return dataPtr;
  }

  togglePause() {
    this.paused = !this.paused;
    return this.paused;
  }

  isPaused() {
    return this.paused;
  }

  resume() {
    this.stopped = false;
    this.paused = false;
  }

  canPlay(fileExtension) {
    return this.fileExtensions.indexOf(fileExtension.toLowerCase()) !== -1;
  }

  // A new load replaces any pending work from the previous song. Async player
  // operations must check the signal after each await before changing state.
  beginLoad() {
    if (this.pendingLoad) this.pendingLoad.abort();
    this.pendingLoad = new AbortController();
    this.songUrl = null;
    this.catalogMeta = {};
    this.catalogMetaPromise = null;
    this.resetFade();
    return this.pendingLoad.signal;
  }

  fetchCatalogMetadata(filepath, loadSignal = this.pendingLoad?.signal) {
    if (!filepath || filepath.startsWith('local/')) {
      return Promise.resolve({});
    }
    if (this.catalogMetaPromise) {
      return this.catalogMetaPromise;
    }
    const metadataUrl = getMetadataUrlForFilepath(filepath);
    this.catalogMetaPromise = axios.get(metadataUrl, {
        fetch: (url, options) => fetch(url, { ...options, signal: loadSignal }),
      })
      .then(response => {
        if (loadSignal?.aborted) return {};
        const { imageUrl = null, infoTexts = [], md5 = null, songId = null, soundfont = null } = response.data || {};
        this.catalogMeta = {
          imageUrl,
          infoTexts,
          md5,
          songId,
          soundfont,
        };
        if (!this.stopped) {
          this.emit('playerStateUpdate', this.getCatalogState());
        }
        return this.catalogMeta;
      })
      .catch(e => {
        if (!loadSignal?.aborted) console.warn('Could not load metadata:', e);
        return {};
      });
    return this.catalogMetaPromise;
  }

  /**
   * @param {ArrayBuffer} data - File contents
   * @param {string} filename - Filename for metadata fallback
   */
  async loadData(data, filename) {
    throw Error('Player.loadData() must be implemented.');
  }

  /**
   * Stops audio rendering and resets playback state.
   * Cancels in-flight loads and silences audio output.
   */
  stop() {
    if (this.pendingLoad) {
      this.pendingLoad.abort();
      this.pendingLoad = null;
    }
    this.songUrl = null;
    this.catalogMeta = {};
    this.catalogMetaPromise = null;
    this.stopped = true;
    this.paused = true;
    this.silenceSamplesRemaining = 0;
    this.trailingSilenceSamples = 0;
    this.seekTargetMs = null;
    this.resetFade();
  }

  isPlaying() {
    throw Error('Player.isPlaying() must be implemented.');
  }

  getTempo() { // TODO: rename all tempo to speed
    console.debug(`Player.getTempo() not implemented for ${this.constructor.name}.`);
    return 1;
  }

  setTempo() {
    console.debug(`Player.setTempo() not implemented for ${this.constructor.name}.`);
  }

  setFadeDuration(ms) {
    this.fadeDurationMs = Math.max(0, Number(ms) || 0);
  }

  startFade(startMs = this.getPositionMs()) {
    this.fading = true;
    this.fadeStartMs = startMs;
  }

  resetFade() {
    this.fading = false;
    this.fadeStartMs = null;
    this.trailingSilenceSamples = 0;
  }

  getDurationMs() {
    console.debug(`Player.getDurationMs() not implemented for ${this.constructor.name}.`);
    return 5000;
  }

  getPositionMs() {
    console.debug(`Player.getPositionMs() not implemented for ${this.constructor.name}.`);
    return 0;
  }

  seekMs(ms) {
    this.silenceSamplesRemaining = 0;
    this.trailingSilenceSamples = 0;
    this.seekTargetMs = null;
    this.resetFade();
    console.debug(`Player.seekMs() not implemented for ${this.constructor.name}.`);
  }

  getVoiceMask() {
    console.debug(`Player.getVoiceMask() not implemented for ${this.constructor.name}.`);
    return [];
  }

  setVoiceMask() {
    console.debug(`Player.setVoiceMask() not implemented for ${this.constructor.name}.`);
  }

  /*
  [
    {
      name: 'Sega PSG',
      voices: [
        {
          idx: 0,
          name: 'Pulse 1',
        },
        {
          idx: 1,
          name: 'Pulse 2'
        },
      ],
    },
    {
      name: 'YM2612',
      voices: [
        {
          idx: 2,
          name: 'FM 1',
        },
        {
          idx: 3,
          name: 'FM 2'
        },
      ],
    },
  ]
   */
  getVoiceGroups() {
    const mask = this.getVoiceMask();
    if (!mask || mask.length === 0) return [];
    return [{
      name: 'Voices',
      voices: mask.map((_, i) => ({
        idx: i,
        name: `Voice ${i + 1}`,
      })),
    }];
  }

  getNumSubtunes() {
    return 1;
  }

  getSubtune() {
    return 0;
  }

  playSubtune(subtune) {
    this.silenceSamplesRemaining = 0;
    this.trailingSilenceSamples = 0;
    this.resetFade();
  }

  getMetadata() {
    const metadata = this.metadata || { title: null, author: null };
    return {
      ...metadata,
      imageUrl: metadata.imageUrl || this.catalogMeta?.imageUrl || null,
    };
  }

  getInfoTexts() {
    return this.infoTexts;
  }

  getParamDefs() {
    return this.paramDefs;
  }

  getParamDefault(paramId) {
    const paramDef = this.paramDefs.find(p => p.id === paramId);
    return paramDef?.defaultValue;
  }

  getParameter(paramId) {
    return this.params[paramId];
  }

  setParameter(paramId, value) {
    this.params[paramId] = value;
    if (paramId === 'indefinitePlayback') {
      if (value) {
        this.resetFade();
        this.trailingSilenceSamples = 0;
      } else if (this.hostFade && !this.looping) {
        const duration = this.durationMs || this.getDurationMs();
        const pos = this.getPositionMs();
        if (duration > 0 && pos >= duration && !this.fading) {
          this.startFade(pos);
        }
      }
    }
  }

  resolveParamValue(paramId, transientValue, persistedSettings) {
    // Priority 1: Transient value discovered by the player during load.
    if (transientValue !== undefined && transientValue !== null) {
      return transientValue;
    }

    // Priority 2: User's persisted ("pinned") setting.
    const persistedKey = `${this.playerKey}.${paramId}`;
    if (persistedSettings?.hasOwnProperty(persistedKey)) {
      return persistedSettings[persistedKey];
    }

    // Priority 3: Player's hard-coded default.
    return this.getParamDefault(paramId);
  }

  resolveParamValues(persistedSettings, transientValues = {}) {
    for (const paramDef of this.paramDefs) {
      const paramId = paramDef.id;
      const transientValue = transientValues[paramId];
      const isTransient = transientValue !== undefined && transientValue !== null;
      const resolvedValue = this.resolveParamValue(paramId, transientValue, persistedSettings);
      if (resolvedValue === undefined) continue;
      // Reloading the soundfont is expensive.
      if (paramId === 'soundfont' && this.getParameter(paramId) === resolvedValue) {
        if (this.transientParams) {
          if (isTransient) {
            this.transientParams[paramId] = resolvedValue;
          } else {
            delete this.transientParams[paramId];
            this.params[paramId] = resolvedValue;
          }
        }
        continue;
      }
      this.setParameter(paramId, resolvedValue, isTransient);
    }
  }

  getParamValues() {
    const paramValues = {};
    if (this.getParameter) {
      for (const def of this.paramDefs) {
        paramValues[def.id] = this.getParameter(def.id);
      }
    }
    return paramValues;
  }

  getCatalogState() {
    return {
      metadata: this.getMetadata(),
      infoTexts: [...this.getInfoTexts(), ...(this.catalogMeta?.infoTexts || [])],
      md5: this.catalogMeta?.md5 || null,
      songId: this.catalogMeta?.songId || null,
    };
  }

  getBasePlayerState() {
    this.durationMs = this.getDurationMs() || 0;
    return {
      ...this.getCatalogState(),
      durationMs: this.durationMs,
      positionMs: this.getPositionMs(),
      numSubtunes: this.getNumSubtunes(),
      subtune: this.getSubtune(),
      paramDefs: this.getParamDefs(),
      paramValues: this.getParamValues(),
      tempo: this.getTempo(),
      voiceMask: this.getVoiceMask(),
      voiceGroups: this.getVoiceGroups(),
      paused: this.paused,
    };
  }

  setLooping(looping) {
    this.looping = looping;
    if (looping) this.resetFade();
  }

  setSilenceDuration(seconds) {
    const val = Number(seconds);
    this.silenceDuration = isNaN(val) ? -1 : val;
  }

  handleSongEnd() {
    if (this.silenceDuration >= 0) {
      const trailingSilenceSec = this.trailingSilenceSamples / this.sampleRate;
      const neededSilenceSec = Math.max(0, this.silenceDuration - trailingSilenceSec);
      this.silenceSamplesRemaining = Math.round(neededSilenceSec * this.sampleRate);
      this.trailingSilenceSamples = 0;

      if (this.silenceSamplesRemaining <= 0) {
        this.silenceSamplesRemaining = 0;
        this.advanceOrEnd();
      }
    } else {
      this.trailingSilenceSamples = 0;
      this.advanceOrEnd();
    }
  }

  advanceOrEnd() {
    if (this.getSubtune() + 1 < this.getNumSubtunes()) {
      const res = this.playSubtune(this.getSubtune() + 1);
      if (res !== undefined && res !== 0) {
        this.stop();
        this.emit('playerSongEnd');
      }
    } else {
      this.stop();
      this.emit('playerSongEnd');
    }
  }

  checkTrailingSilence(output) {
    const duration = this.durationMs || this.getDurationMs();
    const position = this.getPositionMs();

    if (duration > 0 && position >= (duration - 5000)) {
      const threshold = 0.001; // -60 dB
      let isSilent = true;
      const left = output[0];
      const right = output[1] || output[0];
      const len = left.length;
      for (let i = 0; i < len; i++) {
        if (Math.abs(left[i]) > threshold || Math.abs(right[i]) > threshold) {
          isSilent = false;
          break;
        }
      }
      this.trailingSilenceSamples = isSilent ? (this.trailingSilenceSamples + this.bufferSize) : 0;

      if (this.trailingSilenceSamples >= (0.4 * this.sampleRate)) {
        return true;
      }
    } else {
      this.trailingSilenceSamples = 0;
    }
    return false;
  }

  processAudio(output) {
    if (this.silenceSamplesRemaining > 0) {
      for (let ch = 0; ch < output.length; ch++) {
        output[ch].fill(0);
      }
      if (!this.paused) {
        this.silenceSamplesRemaining -= this.bufferSize;
        if (this.silenceSamplesRemaining <= 0) {
          this.silenceSamplesRemaining = 0;
          this.advanceOrEnd();
        }
      }
      return;
    }

    const start = performance.now();
    this.processAudioInner(output);
    const end = performance.now();

    if (this.stopped || this.paused) return;
    if (this.silenceSamplesRemaining > 0) {
      for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
      return;
    }

    // Apply anti-pop smoothing and attenuation during seek
    if (this.seekTargetMs) {
      const fadeLength = Math.min(256, Math.floor(this.bufferSize / 2));
      for (let ch = 0; ch < output.length; ch++) {
        const channel = output[ch];
        for (let i = 0; i < fadeLength; i++) {
          const fade = i / fadeLength;
          channel[i] *= fade;
          channel[this.bufferSize - (i + 1)] *= fade;
        }
        for (let i = 0; i < this.bufferSize; i++) {
          channel[i] *= 0.2;
        }
      }
    }

    // Early silence cutoff (for gapless transitions and dead-air trimming)
    if (!this.fading && !this.looping && !this.params.indefinitePlayback) {
      if (this.checkTrailingSilence(output)) {
        this.handleSongEnd();
        for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
        return;
      }
    }

    // Host Fade (for engines without native fadeout, e.g. GME and SID)
    if (this.hostFade && !this.looping && !this.params.indefinitePlayback) {
      const duration = this.durationMs || this.getDurationMs();
      const pos = this.getPositionMs();

      if (!this.fading && duration > 0 && pos >= duration) {
        this.startFade(pos);
      }

      if (this.fading && this.fadeStartMs !== null) {
        const elapsed = pos - this.fadeStartMs;
        if (elapsed >= this.fadeDurationMs || this.fadeDurationMs === 0) {
          this.resetFade();
          this.handleSongEnd();
          for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
          return;
        }
        const fadeFactor = Math.pow(0.025, elapsed / this.fadeDurationMs);
        for (let ch = 0; ch < output.length; ch++) {
          const channel = output[ch];
          for (let i = 0; i < channel.length; i++) {
            channel[i] *= fadeFactor;
          }
        }
      }
    }

    if (this.debug) {
      this.renderTime += end - start;
      this.timeCount++;
      if (this.timeCount >= this.perfLoggingInterval) {
        const cost = this.renderTime / this.timeCount;
        const budget = 1000 * this.bufferSize / this.sampleRate;
        console.log(
          '[%s] %s ms to render %d frames (%s ms) (%s% utilization)',
          this.constructor.name,
          cost.toFixed(2),
          this.bufferSize,
          budget.toFixed(1),
          (100 * cost / budget).toFixed(1),
        );
        this.renderTime = 0.0;
        this.timeCount = 0;
      }
    }
  }

  processAudioInner() {
    throw Error('Player.processAudioInner() must be implemented.');
  }

  async muteAudioDuringCall(audioNode, fn) {
    // Workaround to eliminate stuttering.
    if (audioNode?.context?.state === 'running') {
      console.debug('Suspending audio context during expensive operation...');
      await audioNode.context.suspend();
      fn();
      await audioNode.context.resume();
    } else {
      fn();
    }
  }

  handleFileSystemReady() {}

  static metadataFromFilepath(filepath) {
    // Guess metadata from path/filename for MIDI files.
    // Assumes structure:  /Game MIDI/{game}/**/{title}
    //             ...or:  /MIDI/{artist}/**/{title}
    const parts = filepath.split('/');
    const meta = {};
    meta.title = parts.pop();
    meta.system = parts.shift();
    if (meta.system === 'Game MIDI') {
      meta.game = parts.shift();
    } else {
      meta.artist = parts.shift();
    }
    return meta;
  }
}

/**
 * Polyfill requestIdleCallback, which is used by doIncrementalSeek.
 * Still not supported in Safari as of March 2025.
 * @see https://developers.google.com/web/updates/2015/08/using-requestidlecallback
 */
window.requestIdleCallback = window.requestIdleCallback ||
  function (cb) {
    return setTimeout(function () {
      var start = Date.now();
      cb({
        didTimeout: false,
        timeRemaining: function () {
          return Math.max(0, 50 - (Date.now() - start));
        }
      });
    }, 1);
  };

window.cancelIdleCallback = window.cancelIdleCallback ||
  function (id) {
    clearTimeout(id);
  };
