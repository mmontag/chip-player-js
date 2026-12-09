import Player from "./Player.js";
import { ensureEmscFileWithData, ensureEmscFileWithUrl, pathJoin, resolveRelativeUrl } from '../util';
import pathe from 'pathe';
import autoBind from 'auto-bind';
import chipImage from '../images/chip.png';

const fileExtensions = [
  'mdx',
];
const MOUNTPOINT = '/mdx';
const INT16_MAX = Math.pow(2, 16) - 1;
const DEFAULT_MAX_LOOPS = 3;

export default class MDXPlayer extends Player {
  paramDefs = [
    {
      id: 'indefinitePlayback',
      label: 'Indefinite Playback',
      type: 'toggle',
      hint: 'Ignore track length metadata for looping tracks and loop indefinitely.',
      defaultValue: false,
    },
  ];

  constructor(...args) {
    super(...args);
    autoBind(this);

    // Initialize MDX filesystem
    this.core.FS.mkdirTree(MOUNTPOINT);
    this.core.FS.mount(this.core.FS.filesystems.IDBFS, {}, MOUNTPOINT);

    this.playerKey = 'mdx';
    this.name = 'Sharp X68000 MDX Player';
    this.speed = 1;
    this.isOpen = false;
    this.mdxCtx = this.core._mdx_create_context();
    this.core._mdx_set_rate(this.sampleRate);
    this.fileExtensions = fileExtensions;
    this.buffer = this.core._malloc(this.bufferSize * 4); // 2 ch, 16-bit
  }

  async loadData(data, filename, persistedSettings) {
    const loadSignal = this.pendingLoad?.signal || this.beginLoad();
    // MDXPlayer reads song data from the Emscripten filesystem,
    // rather than loading bytes from memory like other players.
    let err;
    this.filepathMeta = Player.metadataFromFilepath(filename);
    const dir = pathe.dirname(filename);
    const mdxFilename = pathJoin(MOUNTPOINT, filename);
    // First, write MDX track into Emscripten filesystem (transient; keep .pdx cached in IDBFS).
    return ensureEmscFileWithData(this.core, mdxFilename, data, /*forceWrite=*/false, /*syncToIdb=*/false)
      .then(() => {
        if (loadSignal.aborted) return;
        const pdx = this.core.ccall(
          'mdx_get_pdx_filename', 'string',
          ['number', 'string'],
          [this.mdxCtx, mdxFilename],
        );
        if (pdx) {
          const pdxFilename = pathJoin(MOUNTPOINT, dir, pdx);
          // MDX files were authored on case-insensitive filesystems, while servers
          // are case-sensitive (local archive uses UPPERCASE, Modland uses mixed/lowercase).
          const candidates = [...new Set([pdx, pdx.toUpperCase(), pdx.toLowerCase()])];
          return (async () => {
            let lastErr;
            for (const candidate of candidates) {
              if (loadSignal.aborted) return;
              const pdxUrl = resolveRelativeUrl(this.songUrl, candidate);
              try {
                return await ensureEmscFileWithUrl(this.core, pdxFilename, pdxUrl, loadSignal);
              } catch (e) {
                lastErr = e;
              }
            }
            throw lastErr;
          })();
        }
      })
      .then(() => {
        if (loadSignal.aborted) return;
        return this.muteAudioDuringCall(this.audioNode, () => {
          if (loadSignal.aborted) return;
          err = this.core.ccall(
            'mdx_open', 'number',
            ['number', 'string', 'string'],
            [this.mdxCtx, mdxFilename, MOUNTPOINT],
          );

          if (err !== 0) {
            console.error("mdx_load_file failed. error code: %d", err);
            throw Error('mdx_load_file failed');
          }
          this.isOpen = true;

          // Metadata
          const titleBufLen = 1024;
          const ptr = this.core._malloc(titleBufLen);
          this.core._mdx_get_title(this.mdxCtx, ptr);
          const buf = this.core.HEAPU8.subarray(ptr, ptr + titleBufLen);
          const nullIdx = buf.indexOf(0);
          const len = nullIdx === -1 ? buf.length : nullIdx;
          const title = new TextDecoder("shift-jis").decode(buf.subarray(0, len));
          if (this.core._free) this.core._free(ptr);
          this.metadata = { title: title || pathe.basename(filename) };

          this.resolveParamValues(persistedSettings);
          this.setTempo(persistedSettings.tempo || 1);
          this.resume();
          this.emit('playerStateUpdate', this.getBasePlayerState());
        });
      });
  }

  processAudioInner(channels) {
    let i, ch;

    if (this.paused) {
      for (ch = 0; ch < channels.length; ch++) {
        channels[ch].fill(0);
      }
      return;
    }

    const next = this.core._mdx_calc_sample(this.mdxCtx, this.buffer, this.bufferSize);
    if (next === 0) {
      for (ch = 0; ch < channels.length; ch++) {
        channels[ch].fill(0);
      }
      this.handleSongEnd();
      return;
    }

    for (ch = 0; ch < channels.length; ch++) {
      for (i = 0; i < this.bufferSize; i++) {
        channels[ch][i] = this.core.getValue(
          this.buffer +           // Interleaved channel format
          i * 2 * 2 +             // frame offset   * bytes per sample * num channels +
          ch * 2,                 // channel offset * bytes per sample
          'i16'                   // the sample values are signed 16-bit integers
        ) / INT16_MAX;
      }
    }
  }

  getTempo() {
    return this.speed;
  }

  setTempo(val) {
    this.speed = val;
    return this.core._mdx_set_speed(this.mdxCtx, val);
  }

  getPositionMs() {
    return this.core._mdx_get_position_ms(this.mdxCtx);
  }

  getDurationMs() {
    if (this.core._mdx_get_length_ms) {
      return this.core._mdx_get_length_ms(this.mdxCtx);
    }
    return this.core._mdx_get_length(this.mdxCtx) * 1000;
  }

  isPlaying() {
    return !this.isPaused();
  }

  getVoiceGroups() {
    if (!this.mdxCtx) return [];
    const voiceGroups = [];
    const numVoices = this.core._mdx_get_tracks(this.mdxCtx);
    let currGroup;
    for (let i = 0; i < numVoices; i++) {
      const voiceName = this.core.UTF8ToString(this.core._mdx_get_track_name(this.mdxCtx, i));
      if (i === 0) {
        currGroup = {
          name: 'YM2151 (OPM)',
          icon: chipImage,
          voices: [],
        };
        voiceGroups.push(currGroup);
      }
      if (i === 8) {
        currGroup = {
          name: numVoices === 9 ? 'OKI MSM6258' : 'Mercury Unit (PCM8)',
          icon: chipImage,
          voices: [],
        };
        voiceGroups.push(currGroup);
      }
      currGroup.voices.push({
        idx: i,
        name: voiceName,
      });
    }
    return voiceGroups;
  }

  getVoiceMask() {
    const voiceMask = [];
    const mask = this.core._mdx_get_track_mask(this.mdxCtx);
    for (let i = 0; i < this.core._mdx_get_tracks(this.mdxCtx); i++) {
      voiceMask.push(((mask >> i) & 1) === 0);
    }
    return voiceMask;
  }

  setVoiceMask(voiceMask) {
    let mask = 0;
    voiceMask.forEach((isEnabled, i) => {
      if (!isEnabled) {
        mask += 1 << i;
      }
    });
    if (this.mdxCtx) this.core._mdx_set_track_mask(this.mdxCtx, mask);
  }

  seekMs(seekMs) {
    this.muteAudioDuringCall(this.audioNode, () =>
      this.core._mdx_set_position_ms(this.mdxCtx, seekMs)
    );
  }

  setParameter(id, value) {
    switch (id) {
      case 'indefinitePlayback':
        value = !!value;
        this.params[id] = value;
        if (this.mdxCtx && this.core._mdx_set_max_loop) {
          this.core._mdx_set_max_loop(this.mdxCtx, value ? 0 : DEFAULT_MAX_LOOPS);
        }
        break;
      default:
    }
  }

  stop() {
    super.stop();
    if (this.isOpen) {
      this.core._mdx_close(this.mdxCtx);
      this.isOpen = false;
    }
    console.debug('MDXPlayer.stop()');
  }
}
