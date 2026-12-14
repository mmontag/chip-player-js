import autoBind from 'auto-bind';
import debounce from 'lodash/debounce';
import pathe from 'pathe';
import MIDIFile from './midi/midi-helpers';
import { estimateMidiInitialGain } from './midi/midi-headroom';
import MIDIFilePlayer from './MIDIFilePlayer';
import Player from './Player';
import { SOUNDFONTS, SOUNDFONT_MOUNTPOINT, SOUNDFONT_URL_PATH } from '../config';
import { GM_DRUM_KITS, GM_INSTRUMENTS } from '../gm-patch-map';
import { CHANNEL_COLORS } from '../piano-roll/config';
import {
  ensureEmscFileWithUrl,
  remap01
} from '../util';

let core = null;

const dummyMidiOutput = {
  send: () => {
  }
};

const midiDevices = [
  dummyMidiOutput,
];

const fileExtensions = [
  'mid',
  'midi',
  'smf',
];

// These correspond to synthIds in tinyplayer.c:
const MIDI_ENGINE_LIBFLUIDLITE = 0; // g_Synths[0] = fluidSynth;
const MIDI_ENGINE_LIBADLMIDI = 1;   // g_Synths[1] = adlSynth;
const MIDI_ENGINE_WEBMIDI = 2;

// Pre-clipping float32 peak guard for libFluidLite (which renders unclamped floats)
const FLUID_PEAK_CEILING = 0.708;     // -3.0 dBFS ceiling for inter-sample peak headroom
const FLUID_MIN_AUTO_GAIN = 0.1;      // -20 dB attenuation floor
const FLUID_MAX_ACTIVE_GAIN = 0.95;   // Ignore negligible attenuation (> 0.95x / < 0.45 dB)
const FLUID_RAMP_MAX_SAMPLES = 64;    // ~1.5 ms click-free intra-block gain ramp

export default class MIDIPlayer extends Player {
  paramDefs = [
    {
      id: 'synthengine',
      label: 'Synth Engine',
      type: 'enum',
      options: [{
        label: 'MIDI Synthesis Engine',
        items: [
          { label: 'SoundFont (libFluidLite)', value: MIDI_ENGINE_LIBFLUIDLITE },
          { label: 'Adlib/OPL3 FM (libADLMIDI)', value: MIDI_ENGINE_LIBADLMIDI },
          { label: 'MIDI Device (Web MIDI)', value: MIDI_ENGINE_WEBMIDI },
        ],
      }],
      defaultValue: 0,
    },
    {
      id: 'soundfont',
      label: 'Soundfont',
      type: 'enum',
      options: SOUNDFONTS,
      // Small Soundfonts - GMGSx Plus
      defaultValue: SOUNDFONTS[1].items[0].value,
      dependsOn: {
        param: 'synthengine',
        value: MIDI_ENGINE_LIBFLUIDLITE,
      },
    },
    {
      id: 'reverb',
      label: 'Reverb',
      type: 'number',
      min: 0.0,
      max: 1.0,
      step: 0.01,
      defaultValue: 0.33,
      dependsOn: {
        param: 'synthengine',
        value: MIDI_ENGINE_LIBFLUIDLITE,
      },
    },
    {
      id: 'chorus',
      label: 'Chorus',
      type: 'number',
      min: 0.0,
      max: 1.0,
      step: 0.01,
      defaultValue: 0.5,
      dependsOn: {
        param: 'synthengine',
        value: MIDI_ENGINE_LIBFLUIDLITE,
      },
    },
    {
      id: 'fluidpoly',
      label: 'Polyphony',
      type: 'number',
      min: 4,
      max: 256,
      step: 4,
      defaultValue: 128,
      dependsOn: {
        param: 'synthengine',
        value: MIDI_ENGINE_LIBFLUIDLITE,
      },
    },
    {
      id: 'opl3bank',
      label: 'OPL3 Bank',
      type: 'enum',
      options: [],
      defaultValue: 58, // Windows 95 bank
      dependsOn: {
        param: 'synthengine',
        value: MIDI_ENGINE_LIBADLMIDI,
      },
    },
    {
      id: 'mididevice',
      label: 'MIDI Device',
      type: 'enum',
      options: [{
        label: 'MIDI Output Devices',
        items: [{ label: 'Dummy device', value: 0 }],
      }],
      defaultValue: 0,
      dependsOn: {
        param: 'synthengine',
        value: MIDI_ENGINE_WEBMIDI,
      },
    },
    {
      id: 'autoengine',
      label: 'Auto Synth Engine Switching',
      hint: 'Switch synth engine based on filenames. Files containing "FM" will play through Adlib/OPL3 synth.',
      type: 'toggle',
      defaultValue: true,
    },
    {
      id: 'gmreset',
      label: 'GM Reset',
      hint: 'Send a General MIDI Reset sysex and reset all controllers on all channels.',
      type: 'button',
    },
    {
      id: 'clearusersoundfonts',
      label: 'Clear User Soundfonts',
      hint: 'Delete all uploaded user SoundFonts.',
      type: 'button',
      dependsOn: {
        param: 'synthengine',
        value: MIDI_ENGINE_LIBFLUIDLITE,
      },
    },
  ];

  constructor(...args) {
    super(...args);
    autoBind(this);

    core = this.core;
    core._tp_init(this.sampleRate);

    // Initialize Soundfont filesystem
    core.FS.mkdir(SOUNDFONT_MOUNTPOINT);
    core.FS.mount(core.FS.filesystems.IDBFS, {}, SOUNDFONT_MOUNTPOINT);

    this.playerKey = 'midi';
    this.name = 'MIDI Player';
    this.fileExtensions = fileExtensions;
    this.buffer = core._malloc(this.bufferSize * 4 * 2); // f32 * 2 channels
    this.midiFilePlayer = new MIDIFilePlayer({
      // playerStateUpdate is debounced to prevent flooding program change events
      programChangeCb: debounce(() => this.emit('playerStateUpdate', {
        voiceGroups: this.getVoiceGroups(),
      }), 200),
      output: dummyMidiOutput,
      skipSilence: true,
      sampleRate: this.sampleRate,
      synth: {
        // TODO: Consider removing the tiny player (tp), since a lot of MIDI is now implemented in JS.
        //       All it's really doing is hiding the FluidSynth and libADLMIDI insances behind a singleton.
        //       C object ("context") pointers could also be hidden at the JS layer, if those are annoying.
        //       The original benefit was to tie in tml.h (MIDI file reader) which is not used any more.
        //       Besides, MIDIPlayer.js already calls directly into libADLMIDI functions.
        //       see also ../../scripts/build-chip-core.js:29
        noteOn: core._tp_note_on,
        noteOff: core._tp_note_off,
        pitchBend: core._tp_pitch_bend,
        controlChange: core._tp_control_change,
        programChange: core._tp_program_change,
        panic: core._tp_panic,
        panicChannel: core._tp_panic_channel,
        render: core._tp_render,
        reset: core._tp_reset,
        getValue: core.getValue,
      },
    });

    // Populate OPL3 banks
    const numBanks = core._adl_getBanksCount();
    const ptr = core._adl_getBankNames();
    const oplBanks = [];
    for (let i = 0; i < numBanks; i++) {
      oplBanks.push({
        label: core.UTF8ToString(core.getValue(ptr + i * 4, '*')),
        value: i,
      });
    }
    this.paramDefs.find(def => def.id === 'opl3bank').options =
      [{ label: 'OPL3 Bank', items: oplBanks }];

    this.webMidiIsInitialized = false;
    // this.midiFilePlayer = new MIDIFilePlayer({ output: dummyMidiOutput });

    // Initialize parameters
    this.params = {};
    // Transient parameters hold a parameter that is valid only for the current song.
    // They are reset when another song is loaded.
    this.transientParams = {};
    this.paramDefs.filter(p => p.id !== 'soundfont').forEach(p => this.setParameter(p.id, p.defaultValue));
    this.activeAuditionPitches = [];
    this.auditionTailTimeout = null;
    this._wasStoppedBeforeAudition = false;
    this.auditionChannel = 15;
    this.predictedFluidGain = 1.0;
    this.fluidAutoGain = 1.0;
    this.soundfontLoadSeq = 0;
    this.soundfontLoadPromise = Promise.resolve();
  }

  handleFileSystemReady() {
    const soundfontParam = this.paramDefs.find(paramDef => paramDef.id === 'soundfont');
    if (!this.getParameter('soundfont') && !this.pendingLoad) {
      this.setParameter(soundfontParam.id, soundfontParam.defaultValue);
    }
    this.updateSoundfontParamDefs();
  }

  processAudioInner(channels) {
    const useWebMIDI = this.midiFilePlayer.useWebMIDI;

    // No early return or zero-fill during pause.
    // Notes are allowed to ring out, and the MIDI synth behaves more like external hardware.

    if (useWebMIDI) {
      if (this.midiFilePlayer.processPlay() === 0) {
        this.handleSongEnd();
        return;
      }
    } else {
      if (this.midiFilePlayer.processPlaySynth(this.buffer, this.bufferSize)) {
        const bufferSize = this.bufferSize;
        const heapF32 = core.HEAPF32;
        const baseIdx = this.buffer >> 2;
        const useFluidGuard = this.getParameter('synthengine') === MIDI_ENGINE_LIBFLUIDLITE;
        const leftOut = channels[0];
        const rightOut = channels[1];

        if (useFluidGuard && leftOut && rightOut) {
          const prevGain = this.fluidAutoGain;
          let blockPeak = 0;
          let firstExceedIdx = -1;

          if (heapF32) {
            for (let i = 0; i < bufferSize; i++) {
              const offset = baseIdx + (i << 1);
              const lAbs = Math.abs(heapF32[offset]);
              const rAbs = Math.abs(heapF32[offset + 1]);
              const framePeak = lAbs > rAbs ? lAbs : rAbs;
              if (framePeak > blockPeak) blockPeak = framePeak;
              if (firstExceedIdx === -1 && framePeak * prevGain > FLUID_PEAK_CEILING) {
                firstExceedIdx = i;
              }
            }
          } else {
            for (let i = 0; i < bufferSize; i++) {
              const byteOff = this.buffer + (i << 3);
              const lAbs = Math.abs(core.getValue(byteOff, 'float'));
              const rAbs = Math.abs(core.getValue(byteOff + 4, 'float'));
              const framePeak = lAbs > rAbs ? lAbs : rAbs;
              if (framePeak > blockPeak) blockPeak = framePeak;
              if (firstExceedIdx === -1 && framePeak * prevGain > FLUID_PEAK_CEILING) {
                firstExceedIdx = i;
              }
            }
          }

          const targetGain = (firstExceedIdx !== -1 && blockPeak > 0)
            ? Math.max(FLUID_MIN_AUTO_GAIN, FLUID_PEAK_CEILING / blockPeak)
            : prevGain;
          const shouldAttenuate = firstExceedIdx !== -1 && targetGain <= FLUID_MAX_ACTIVE_GAIN && targetGain < prevGain;

          if (shouldAttenuate) {
            const nextGain = targetGain;
            const rampStart = Math.max(0, firstExceedIdx - FLUID_RAMP_MAX_SAMPLES);
            const rampLen = firstExceedIdx - rampStart;

            if (heapF32) {
              for (let i = 0; i < bufferSize; i++) {
                let g = nextGain;
                if (i < rampStart) {
                  g = prevGain;
                } else if (i < firstExceedIdx && rampLen > 0) {
                  g = prevGain + (nextGain - prevGain) * ((i - rampStart) / rampLen);
                }
                const offset = baseIdx + (i << 1);
                leftOut[i] = heapF32[offset] * g;
                rightOut[i] = heapF32[offset + 1] * g;
              }
            } else {
              for (let i = 0; i < bufferSize; i++) {
                let g = nextGain;
                if (i < rampStart) {
                  g = prevGain;
                } else if (i < firstExceedIdx && rampLen > 0) {
                  g = prevGain + (nextGain - prevGain) * ((i - rampStart) / rampLen);
                }
                const byteOff = this.buffer + (i << 3);
                leftOut[i] = core.getValue(byteOff, 'float') * g;
                rightOut[i] = core.getValue(byteOff + 4, 'float') * g;
              }
            }

            this.fluidAutoGain = nextGain;
            const db = (20 * Math.log10(nextGain)).toFixed(1);
            console.log(
              'MIDIPlayer: peak guard attenuated FluidLite to %sx (%s dB) [peak=%s].',
              nextGain.toFixed(2),
              db,
              blockPeak.toFixed(2),
            );
          } else if (heapF32) {
            if (prevGain === 1.0) {
              for (let i = 0; i < bufferSize; i++) {
                const offset = baseIdx + (i << 1);
                leftOut[i] = heapF32[offset];
                rightOut[i] = heapF32[offset + 1];
              }
            } else {
              for (let i = 0; i < bufferSize; i++) {
                const offset = baseIdx + (i << 1);
                leftOut[i] = heapF32[offset] * prevGain;
                rightOut[i] = heapF32[offset + 1] * prevGain;
              }
            }
          } else {
            for (let i = 0; i < bufferSize; i++) {
              const byteOff = this.buffer + (i << 3);
              leftOut[i] = core.getValue(byteOff, 'float') * prevGain;
              rightOut[i] = core.getValue(byteOff + 4, 'float') * prevGain;
            }
          }
        } else if (heapF32) {
          for (let ch = 0; ch < channels.length; ch++) {
            const out = channels[ch];
            for (let i = 0; i < bufferSize; i++) {
              out[i] = heapF32[baseIdx + (i << 1) + ch];
            }
          }
        } else {
          for (let ch = 0; ch < channels.length; ch++) {
            for (let i = 0; i < bufferSize; i++) {
              channels[ch][i] = core.getValue(
                this.buffer +    // Interleaved channel format
                i * 4 * 2 +      // frame offset   * bytes per sample * num channels +
                ch * 4,          // channel offset * bytes per sample
                'float'
              );
            }
          }
        }
      } else {
        this.handleSongEnd();
        return;
      }
    }
  }

  checkTrailingSilence(output) {
    if (this.midiFilePlayer.useWebMIDI) {
      this.trailingSilenceSamples = 0;
      return false;
    }
    return super.checkTrailingSilence(output);
  }

  metadataFromFilepath(filepath) {
    filepath = decodeURIComponent(filepath); // unescape, %25 -> %
    const parts = filepath.split('/');
    const len = parts.length;
    const meta = {};
    // HACK: MIDI metadata is guessed from filepath
    // based on the directory structure of Chip Player catalog.
    // Ideally, this data should be embedded in the MIDI files.
    if (parts.length >= 3) {
      meta.formatted = {
        title: `${parts[1]} - ${parts[len - 1]}`,
        subtitle: parts[0],
      };
    } else if (parts.length === 2) {
      meta.formatted = {
        title: parts[1],
        subtitle: parts[0],
      }
    } else {
      meta.formatted = {
        title: parts[0],
        subtitle: 'MIDI',
      }
    }
    return meta;
  }

  ensureWebMidiInitialized() {
    if (this.webMidiIsInitialized === true) return;
    this.webMidiIsInitialized = true;

    // Initialize MIDI output devices
    console.debug('Requesting MIDI output devices.');
    if (typeof navigator.requestMIDIAccess === 'function') {
      navigator.requestMIDIAccess({ sysex: true }).then((access) => {
        if (access.outputs.size === 0) {
          console.warn('No MIDI output devices found.');
        } else {
          [...access.outputs.values()].forEach(midiOutput => {
            console.debug('MIDI Output:', midiOutput);
            midiDevices.push(midiOutput);
            this.paramDefs.find(def => def.id === 'mididevice').options[0].items.push({
              label: midiOutput.name,
              value: midiDevices.length - 1,
            });
          });

          // TODO: remove if removing Dummy Device
          this.setParameter('mididevice', 1);
        }
      });
    } else {
      console.warn('Web MIDI API not supported. Try Chrome if you want to use external MIDI output devices.');
    }
  }

  async loadData(data, filepath, persistedSettings) {
    const loadSignal = this.pendingLoad?.signal || this.beginLoad();
    if (this.midiFilePlayer) {
      this.midiFilePlayer.stop();
      this.midiFilePlayer.position = 0;
      this.midiFilePlayer.elapsedTime = 0;
    }
    this.ensureWebMidiInitialized();
    this.metadata = this.metadataFromFilepath(filepath);

    this.setTempo(persistedSettings.tempo || 1);
    const transientParams = {};

    // Transient params: synthengine, opl3bank, soundfont.
    if (this.resolveParamValue('autoengine', undefined, persistedSettings)) {
      transientParams['synthengine'] = this.getSynthengineBasedOnFilename(filepath);
      const opl3Bank = this.getOpl3bankBasedOnFilename(filepath);
      if (opl3Bank != null) {
        transientParams['opl3bank'] = opl3Bank;
      }
    }

    // Load custom Soundfont if present in the metadata response.
    const synthEngine = this.resolveParamValue('synthengine', transientParams['synthengine'], persistedSettings);
    if (synthEngine === MIDI_ENGINE_LIBFLUIDLITE) {
      let useMelodicChannel10 = false;
      const { soundfont: soundfontUrl } = await this.fetchCatalogMetadata(filepath, loadSignal);
      if (loadSignal.aborted) return;
      if (soundfontUrl) {
        let decodedPath = soundfontUrl;
        try {
          decodedPath = decodeURIComponent(new URL(soundfontUrl).pathname);
        } catch {}
        const soundfontBasename = pathe.basename(decodedPath);
        const sf2Path = `user/${soundfontBasename}`;
        transientParams['soundfont'] = sf2Path;
        if (this.getParameter('soundfont') !== sf2Path) {
          await ensureEmscFileWithUrl(core, `${SOUNDFONT_MOUNTPOINT}/${sf2Path}`, soundfontUrl, loadSignal);
          if (loadSignal.aborted) return;
          this.updateSoundfontParamDefs();
        }
        // Melodic mode mean CH 10 becomes like any other channel, using SoundFont bank 0 by default.
        // The MIDI file *must* do an explicit bank select to get bank 128 on CH 10 for drums.
        // This is list is a quick hack for N64 games that don't treat channel 10 like drums.
        // The more correct alternative would be to make sure the MIDI files contain a reliable signal
        // for melodic CH 10; perhaps borrowed from GS or XG standard.
        const melodicDrumSoundfonts = [
          'Centre Court Tennis', 'Goemon', 'Bomberman', 'GoldenEye',
          'Perfect Dark', 'Banjo Kazooie', 'Diddy Kong', 'Zelda'
        ];
        if (melodicDrumSoundfonts.some(sf => decodedPath.includes(sf))) {
          console.debug('MIDI channel 10 melodic mode enabled for %s.', soundfontBasename);
          useMelodicChannel10 = true;
        }
      }
      core._tp_set_ch10_melodic(useMelodicChannel10);
    }

    this.resolveParamValues(persistedSettings, transientParams);
    if (this.getParameter('synthengine') === MIDI_ENGINE_LIBFLUIDLITE) {
      await this.soundfontLoadPromise;
      if (loadSignal.aborted) return;
    }

    const midiFile = new MIDIFile(data);
    // Disabled: 1x per-track CC 102/103 loop unrolling is handled inside MIDIFile.getEvents()
    // so playback and the piano roll visualizer stay in sync and non-looping jingles play once.
    const useTrackLoops = false;
    this.midiFilePlayer.load(midiFile, useTrackLoops);
    const headroom = estimateMidiInitialGain(this.midiFilePlayer.events);
    this.predictedFluidGain = headroom.gain;
    this.fluidAutoGain = headroom.gain;
    if (headroom.gain < 1.0 && this.getParameter('synthengine') === MIDI_ENGINE_LIBFLUIDLITE) {
      const db = (20 * Math.log10(headroom.gain)).toFixed(1);
      console.log(
        'MIDIPlayer: predictive headroom attenuated FluidLite to %sx (%s dB) [p99=%s, peak=%s, voices=%d].',
        headroom.gain.toFixed(2),
        db,
        headroom.p99Drive.toFixed(2),
        headroom.peakDrive.toFixed(2),
        headroom.maxVoices,
      );
    }
    this.midiFilePlayer.play();

    this.resume();
    this.emit('playerStateUpdate', this.getBasePlayerState());
  }

  getSynthengineBasedOnFilename(filepath) {
    // Switch to OPL3 engine if filepath contains 'FM'
    const fp = filepath.toLowerCase().replace('_', ' ');
    if (fp.match(/(\bfm|fm\b)/i)) {
      return MIDI_ENGINE_LIBADLMIDI;
    }
    return null;
  }

  getOpl3bankBasedOnFilename(filepath) {
    // Crude bank matching for a few specific games. :D
    const fp = filepath.toLowerCase().replace('_', ' ');
    const opl3def = this.paramDefs.find(def => def.id === 'opl3bank');
    if (opl3def) {
      const opl3banks = opl3def.options[0].items;
      const findBank = (str) => opl3banks.findIndex(bank => bank.label.indexOf(str) > -1);
      let bankId = null;
      if (fp.indexOf('[rick]') > -1) {
        bankId = findBank('Descent:: Rick');
      } else if (fp.indexOf('[ham]') > -1) {
        bankId = findBank('Descent:: Ham');
      } else if (fp.indexOf('[int]') > -1) {
        bankId = findBank('Descent:: Int');
      } else if (fp.indexOf('descent 2') > -1) {
        bankId = findBank('Descent 2');
      } else if (fp.indexOf('magic carpet') > -1) {
        bankId = findBank('Magic Carpet');
      } else if (fp.indexOf('duke nukem') > -1) {
        bankId = findBank('Duke Nukem');
      } else if (fp.indexOf('wacky wheels') > -1) {
        bankId = findBank('Apogee IMF');
      } else if (fp.indexOf('warcraft 2') > -1) {
        bankId = findBank('Warcraft 2');
      } else if (fp.indexOf('warcraft') > -1) {
        bankId = findBank('Warcraft');
      } else if (fp.indexOf('system shock') > -1) {
        bankId = findBank('System Shock');
      } else if (fp.indexOf('/hexen') > -1 || fp.indexOf('/heretic') > -1) {
        bankId = findBank('Hexen');
      } else if (fp.indexOf('/raptor') > -1) {
        bankId = findBank('Raptor');
      } else if (fp.indexOf('/doom 2') > -1) {
        bankId = findBank('Doom 2');
      } else if (fp.indexOf('/doom') > -1) {
        bankId = findBank('DOOM');
      }
      if (bankId != null) {
        return bankId;
      }
    }
    return null;
  }

  isPlaying() {
    return !this.midiFilePlayer.paused;
  }

  stop() {
    if (this.auditionTailTimeout) {
      clearTimeout(this.auditionTailTimeout);
      this.auditionTailTimeout = null;
    }
    this.activeAuditionPitches = [];
    this._wasStoppedBeforeAudition = false;
    this.predictedFluidGain = 1.0;
    this.fluidAutoGain = 1.0;
    if (this.midiFilePlayer) {
      this.midiFilePlayer.isAuditioning = false;
      this.midiFilePlayer.stop();
    }
    super.stop();
    console.debug('MIDIPlayer.stop()');
  }

  getAuditionChannel() {
    const candidates = [15, 14, 13, 12, 11, 8, 7, 6, 5, 4, 3, 2, 1, 0];
    const unused = candidates.find(ch => !this.midiFilePlayer?.channelsInUse[ch]);
    return unused !== undefined ? unused : 15;
  }

  auditionNoteOn(pitches) {
    if (!pitches || !pitches.length) return;
    const synth = this.midiFilePlayer?.synth;
    if (!synth) return;

    if (this.auditionTailTimeout) {
      clearTimeout(this.auditionTailTimeout);
      this.auditionTailTimeout = null;
    }

    if (this.activeAuditionPitches?.length) {
      this.auditionNoteOff(this.activeAuditionPitches);
    }

    const ch = this.getAuditionChannel();
    this.auditionChannel = ch;
    this.activeAuditionPitches = [...pitches];

    if (this.stopped) {
      this._wasStoppedBeforeAudition = true;
      this.stopped = false;
      this.fluidAutoGain = 1.0;
    }
    if (this.midiFilePlayer) {
      this.midiFilePlayer.isAuditioning = true;
      this.midiFilePlayer.setChannelMute(ch, false);
    }

    synth.programChange(ch, 0); // Acoustic Grand Piano
    synth.controlChange(ch, 7, 100); // Channel Volume
    synth.controlChange(ch, 11, 127); // Expression
    synth.controlChange(ch, 10, 64); // Pan Center
    synth.controlChange(ch, 64, 0); // Sustain off
    synth.pitchBend(ch, 8192); // Pitch bend center

    for (const pitch of pitches) {
      synth.noteOn(ch, pitch, 90);
    }
  }

  auditionNoteOff(pitches) {
    const synth = this.midiFilePlayer?.synth;
    const ch = this.auditionChannel ?? 15;
    if (synth && pitches && pitches.length) {
      for (const pitch of pitches) {
        synth.noteOff(ch, pitch);
      }
    }
    this.activeAuditionPitches = [];

    if (this._wasStoppedBeforeAudition) {
      if (this.auditionTailTimeout) {
        clearTimeout(this.auditionTailTimeout);
      }
      this.auditionTailTimeout = setTimeout(() => {
        this.auditionTailTimeout = null;
        if (this._wasStoppedBeforeAudition && !this.activeAuditionPitches.length) {
          this.stopped = true;
          this._wasStoppedBeforeAudition = false;
          if (this.midiFilePlayer) {
            this.midiFilePlayer.isAuditioning = false;
          }
        }
      }, 1500);
    } else if (this.midiFilePlayer) {
      this.midiFilePlayer.isAuditioning = false;
    }
  }

  togglePause() {
    this.paused = this.midiFilePlayer.togglePause();
    return this.paused;
  }

  getDurationMs() {
    return this.midiFilePlayer.getDuration();
  }

  getPositionMs() {
    return this.midiFilePlayer.getPosition();
  }

  seekMs(ms) {
    this.silenceSamplesRemaining = 0;
    this.trailingSilenceSamples = 0;
    return this.midiFilePlayer.setPosition(ms);
  }

  getTempo() {
    return this.midiFilePlayer.getSpeed();
  }

  setTempo(tempo) {
    this.midiFilePlayer.setSpeed(tempo);
  }

  _getChannelName(ch) {
    if (!this.midiFilePlayer.getChannelInUse(ch)) return '--';
    const pgm = this.midiFilePlayer.channelProgramNums[ch];
    return ch === 9 ? (GM_DRUM_KITS[pgm] || GM_DRUM_KITS[0]) : GM_INSTRUMENTS[pgm];
  }

  getVoiceGroups() {
    if (!this.midiFilePlayer) return [];
    const voices = [];
    for (let ch = 0; ch < 16; ch++) {
      const name = this._getChannelName(ch);
      if (name && name.trim() !== '--') {
        voices.push({
          idx: ch,
          name: name.trim(),
          color: CHANNEL_COLORS[ch % CHANNEL_COLORS.length],
        });
      }
    }
    return [{
      name: 'Channels',
      voices,
    }];
  }

  getVoiceMask() {
    return [...this.midiFilePlayer.channelMask];
  }

  setVoiceMask(voiceMask) {
    voiceMask.forEach((isEnabled, ch) => {
      this.midiFilePlayer.setChannelMute(ch, !isEnabled);
    });
  }

  getInfoTexts() {
    return [this.midiFilePlayer.textInfo.join('\n')].filter(text => text !== '');
  }

  getParameter(id) {
    if (id === 'fluidpoly') return core._tp_get_polyphony();
    if (this.transientParams[id] != null) return this.transientParams[id];
    return this.params[id];
  }

  updateSoundfontParamDefs() {
    this.paramDefs = this.paramDefs.map(paramDef => {
      if (paramDef.id === 'soundfont') {
        const userSoundfonts = paramDef.options[0];
        const userSoundfontPath = `${SOUNDFONT_MOUNTPOINT}/user/`;
        if (core.FS.analyzePath(userSoundfontPath).exists) {
          userSoundfonts.items = core.FS.readdir(userSoundfontPath).filter(f => f.match(/\.sf2$/i)).map(f => ({
            label: decodeURI(f),
            value: `user/${f}`,
          }));
        }
      }
      return paramDef;
    });
  }

  clearUserSoundfonts() {
    const userSoundfontPath = `${SOUNDFONT_MOUNTPOINT}/user`;
    if (core.FS.analyzePath(userSoundfontPath).exists) {
      const files = core.FS.readdir(userSoundfontPath).filter(f => f !== '.' && f !== '..');
      for (const file of files) {
        core.FS.unlink(`${userSoundfontPath}/${file}`);
      }
      core.FS.syncfs(false, (err) => {
        if (err) {
          console.error('Error synchronizing soundfonts to indexeddb.', err);
        } else {
          console.debug('Synchronized soundfonts to indexeddb.');
        }
      });
    }

    this.updateSoundfontParamDefs();

    if (this.getParameter('soundfont')?.startsWith('user/')) {
      this.setParameter('soundfont', this.getParamDefault('soundfont'));
    }

    this.emit('playerStateUpdate', {
      paramDefs: this.getParamDefs(),
      paramValues: this.getParamValues(),
    });
  }

  setTransientParameter(id, value) {
    if (value == null) {
      // Unset the transient parameter.
      this.setParameter(id, this.params[id]);
    } else {
      this.setParameter(id, value, true);
    }
  }

  setFluidChorus(value) {
    const fluidSynth = core._tp_get_fluid_synth();
    if (value === 0) {
      core._fluid_synth_set_chorus_on(fluidSynth, false);
    } else {
      core._fluid_synth_set_chorus_on(fluidSynth, true);
      // FLUID_CHORUS_DEFAULT_N 3 (0 to 99)
      const nr = 3;
      // FLUID_CHORUS_DEFAULT_LEVEL 2.0f (0 to 10)
      const level = Math.round(remap01(value, 0, 4));
      // FLUID_CHORUS_DEFAULT_SPEED 0.3f (0.29 to 5)
      const speed = 0.3;
      // FLUID_CHORUS_DEFAULT_DEPTH 8.0f (0 to ~100)
      const depthMs = Math.round(remap01(value, 2, 14));
      // FLUID_CHORUS_DEFAULT_TYPE FLUID_CHORUS_MOD_SINE
      //   FLUID_CHORUS_MOD_SINE = 0,
      //   FLUID_CHORUS_MOD_TRIANGLE = 1
      const type = 0;
      // (fluid_synth_t* synth, int nr, double level, double speed, double depth_ms, int type)
      core._fluid_synth_set_chorus(fluidSynth, nr, level, speed, depthMs, type);
    }
  }

  setParameter(id, value, isTransient=false) {
    switch (id) {
      case 'synthengine':
        value = parseInt(value, 10);
        this.midiFilePlayer.panic();
        this.trailingSilenceSamples = 0;
        if (value === MIDI_ENGINE_WEBMIDI) {
          this.midiFilePlayer.setUseWebMIDI(true);
        } else {
          this.midiFilePlayer.setUseWebMIDI(false);
          core._tp_set_synth_engine(value);
          if (value === MIDI_ENGINE_LIBFLUIDLITE) {
            this.fluidAutoGain = this.predictedFluidGain;
          }
        }
        break;
      case 'soundfont': {
        const defaultSf = this.getParamDefault('soundfont');
        if (value?.startsWith('user/') && !core.FS.analyzePath(`${SOUNDFONT_MOUNTPOINT}/${value}`).exists) {
          console.warn('User soundfont "%s" not found locally; falling back to %s.', value, defaultSf);
          value = defaultSf;
          if (this.getParameter('soundfont') === value) break;
        }
        const url = `${SOUNDFONT_URL_PATH}/${value}`;
        const seq = ++this.soundfontLoadSeq;
        this.soundfontLoadPromise = ensureEmscFileWithUrl(core, `${SOUNDFONT_MOUNTPOINT}/${value}`, url)
          .then(filename => {
            if (seq === this.soundfontLoadSeq) return this._loadSoundfont(filename, seq);
          })
          .catch(err => {
            if (seq !== this.soundfontLoadSeq || value === defaultSf) throw err;
            console.warn('Failed to load soundfont "%s" (%s); falling back to %s.', value, err.message, defaultSf);
            this.setParameter('soundfont', defaultSf, isTransient);
            return this.soundfontLoadPromise;
          });
        break;
      }
      case 'reverb':
        // TODO: call fluidsynth directly from JS, similar to chorus
        value = parseFloat(value);
        core._tp_set_reverb(value);
        break;
      case 'chorus':
        value = parseFloat(value);
        this.setFluidChorus(value);
        break;
      case 'fluidpoly':
        // TODO: call fluidsynth directly from JS, similar to chorus
        value = parseInt(value, 10);
        core._tp_set_polyphony(value);
        break;
      case 'opl3bank':
        value = parseInt(value, 10);
        core._tp_set_bank(value);
        break;
      case 'autoengine':
        value = !!value;
        break;
      case 'mididevice':
        this.midiFilePlayer.setOutput(midiDevices[value]);
        break;
      case 'gmreset':
        this.midiFilePlayer.reset();
        break;
      case 'clearusersoundfonts':
        this.clearUserSoundfonts();
        break;
      default:
        console.warn('MIDIPlayer has no parameter with id "%s".', id);
    }
    // This should be the only place we modify transientParams.
    if (isTransient) {
      this.transientParams[id] = value;
    } else {
      delete this.transientParams[id];
      this.params[id] = value;
    }
  }

  _loadSoundfont(filename, seq = this.soundfontLoadSeq) {
    return this.muteAudioDuringCall(this.audioNode, () => {
      if (seq !== this.soundfontLoadSeq) return;
      console.log('Loading soundfont %s...', filename);
      const err = core.ccall('tp_load_soundfont', 'number', ['string'], [filename]);
      this.fluidAutoGain = this.predictedFluidGain;
      if (err !== -1) console.log('Loaded soundfont.');
    });
  }
}
