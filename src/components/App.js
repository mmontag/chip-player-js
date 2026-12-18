import React, { useContext } from 'react';
import autoBindReact from 'auto-bind/react';
import isMobile from 'ismobilejs';
import clamp from 'lodash/clamp';
import shuffle from 'lodash/shuffle';
import pathe from 'pathe';
import { NavLink, Route, Switch, withRouter } from 'react-router-dom';
import Dropzone from 'react-dropzone';

// import ChipCore from '../chip-core';             // separate chunk in initChipCore
// import ChipCoreWasm from '../chip-core.wasm';    // found in chip-core.js by Webpack
import {
  API_BASE,
  DEFAULT_HEADPHONE_MIX,
  DEFAULT_HEADPHONE_MODE,
  LOADING_DELAY_MS,
  MAX_VOICES,
  REPLACE_STATE_ON_SEEK,
  SOUNDFONT_MOUNTPOINT,
  MAX_SAMPLE_RATE,
  FORMATS,
} from '../config';
import {
  ensureEmscFileWithData,
  pathJoin,
  postWithOptionalAuth,
  titlesFromMetadata,
  unlockAudioContext,
  yieldToMain,
} from '../util';
import { logPlaySong } from '../analytics';
import LocalFilesManager from '../LocalFilesManager';
import Sequencer, { NUM_REPEAT_MODES, NUM_SHUFFLE_MODES, REPEAT_OFF, SHUFFLE_OFF } from '../Sequencer';

import GMEPlayer from '../players/GMEPlayer';
import MIDIPlayer from '../players/MIDIPlayer';
import V2MPlayer from '../players/V2MPlayer';
import XMPPlayer from '../players/XMPPlayer';
import N64Player from '../players/N64Player';
import GSFPlayer from '../players/GSFPlayer';
import MDXPlayer from '../players/MDXPlayer';
import VGMPlayer from '../players/VGMPlayer';
import SIDPlayer from '../players/SIDPlayer';

import AppFooter from './AppFooter';
import AppHeader from './AppHeader';
import Browse from './Browse';
import DropMessage from './DropMessage';
import Favorites from './Favorites';
import Search from './Search';
import Visualizer from './Visualizer';
import Toast, { ToastLevels } from './Toast';
import MessageBox from './MessageBox';
import Settings from './Settings';
import LocalFiles from './LocalFiles';
import TopCharts from './TopCharts';
import { UserContext } from './UserProvider';
import { ToastContext } from './ToastProvider';
import Announcements from './Announcements';
import { getDomMetadataText } from '../metadata-inspector';
import HeadphoneConvolver from '../effects/HeadphoneConvolver';

const BASE_URL = process.env.PUBLIC_URL || document.location.origin;

const INITIAL_PLAYBACK_STATE = {
  paused: true,
  ejected: true,
  songLoading: false,
  loadingSongPath: null,
  showLoading: false,
  metadata: {},
  numSubtunes: 0,
  subtune: 0,
  durationMs: 1,
  positionMs: 0,
  songBuffer: null,
  tempo: 1,
  voiceMask: Array(MAX_VOICES).fill(true),
  voiceGroups: [],
  infoTexts: [],
  songPath: null,
  songUrl: null,
  songId: null,
  md5: null,
  paramDefs: [],
  paramValues: {},
};

class App extends React.Component {
  constructor(props) {
    super(props);
    autoBindReact(this);

    this.attachMediaKeyHandlers();
    this.contentAreaRef = React.createRef();
    this.listRef = React.createRef(); // react-virtualized List component ref
    this.visualizerRef = React.createRef();
    this.playContexts = {};
    this.midiPlayer = null; // Need a reference to MIDIPlayer to handle SoundFont loading.
    window.ChipPlayer = this;


    // Initialize audio graph
    // ┌────────────┐      ┌────────────────────┐      ┌────────────┐      ┌─────────────┐
    // │ playerNode ├─────>│ headphoneConvolver ├─────>│  gainNode  ├─────>│ destination │
    // └────────────┘      └────────────────────┘      └────────────┘      └─────────────┘

    // Use 'playback' latency hint and a larger buffer on mobile to halve main-thread
    // ScriptProcessorNode callback frequency while preserving smooth audio playback.
    const latencyHint = 'playback';
    let audioCtx = this.audioCtx = window.audioCtx = new (window.AudioContext || window.webkitAudioContext)({
      latencyHint,
    });

    // Limit the sample rate if needed
    if (audioCtx.sampleRate > MAX_SAMPLE_RATE) {
      console.warn("AudioContext default sample rate was too high (%s). Limiting to %s.", audioCtx.sampleRate, MAX_SAMPLE_RATE);
      let targetRate = audioCtx.sampleRate;
      while (targetRate > MAX_SAMPLE_RATE) {
        targetRate /= 2;
      }
      audioCtx = this.audioCtx = window.audioCtx = new (window.AudioContext || window.webkitAudioContext)({
        latencyHint,
        sampleRate: targetRate,
      });
    }

    const minBufferSize = isMobile.any ? 4096 : 2048;
    const bufferSize = this.bufferSize = Math.max( // Make sure script node bufferSize is at least baseLatency
      Math.pow(2, Math.ceil(Math.log2((audioCtx.baseLatency || 0.001) * audioCtx.sampleRate))), minBufferSize);
    const gainNode = this.gainNode = audioCtx.createGain();
    gainNode.gain.value = 1;
    gainNode.connect(audioCtx.destination);
    const headphoneConvolver = this.headphoneConvolver = new HeadphoneConvolver(audioCtx, BASE_URL);
    headphoneConvolver.output.connect(gainNode);
    const playerNode = this.playerNode = audioCtx.createScriptProcessor(bufferSize, 0, 2);
    playerNode.connect(headphoneConvolver.input);

    unlockAudioContext(audioCtx);
    console.log('Sample rate: %d hz. Base latency: %d. Buffer size: %d.',
      audioCtx.sampleRate, audioCtx.baseLatency * audioCtx.sampleRate, bufferSize);

    this.chipCorePromise = null;
    this.initChipCoreRaf = null;
    this.initChipCoreTimer = null;
    this.headphoneLoadSeq = 0;

    this.state = {
      ...INITIAL_PLAYBACK_STATE,
      loading: true,
      loadingLocalFiles: true,
      headphoneLoading: false,
      showInfo: false,
      metadataText: null,
      volume: 100,
      repeat: REPEAT_OFF,
      shuffle: SHUFFLE_OFF,
      directories: {},
      localFiles: [],
      theaterMode: false,
    };
  }

  componentDidMount() {
    const initialMode = this.props.userContext?.settings?.headphoneMode ?? DEFAULT_HEADPHONE_MODE;
    const initialMix = this.props.userContext?.settings?.headphoneMix ?? DEFAULT_HEADPHONE_MIX;
    this.applyHeadphoneSettings(initialMode, initialMix);

    // Schedule chip-core init right after first paint so the UI shell paints first.
    this.initChipCoreRaf = requestAnimationFrame(() => {
      this.initChipCoreRaf = null;
      this.initChipCoreTimer = setTimeout(() => {
        this.initChipCoreTimer = null;
        this.ensureChipCore();
      }, 0);
    });
  }

  applyHeadphoneSettings(mode, mix) {
    if (!this.headphoneConvolver) return;
    this.headphoneConvolver.setMix(mix);

    const loadSeq = ++this.headphoneLoadSeq;
    const showLoading = !this.headphoneConvolver.isCached(mode);
    if (showLoading) {
      this.setState({ headphoneLoading: true });
    }

    this.headphoneConvolver.setModel(mode)
      .then(() => {
        if (loadSeq === this.headphoneLoadSeq && this.state.headphoneLoading) {
          this.setState({ headphoneLoading: false });
        }
      })
      .catch((e) => {
        console.error('Error loading headphone BRIR model:', e);
        if (loadSeq === this.headphoneLoadSeq) {
          this.setState({ headphoneLoading: false });
          this.props.toastContext.enqueueToast(
            `Could not load headphone mode: ${e.message}`,
            ToastLevels.ERROR
          );
        }
      });
  }

  ensureChipCore() {
    if (!this.chipCorePromise) {
      this.chipCorePromise = this.initChipCore(this.audioCtx, this.playerNode, this.bufferSize);
    }
    return this.chipCorePromise;
  }

  async initChipCore(audioCtx, playerNode, bufferSize) {
    // Load the chip-core Emscripten runtime
    const { default: ChipCore } = await import(/* webpackChunkName: "chip-core" */ '../chip-core');
    try {
      this.chipCore = await ChipCore({
        // Webpack performs automatic asset relinking on chip-core.wasm
        print: (msg) => console.debug('[stdout] ' + msg),
        printErr: (msg) => console.debug('[stderr] ' + msg),
      });
    } catch (e) {
      // Browser doesn't support WASM (Safari in iOS Simulator)
      this.setState({ loading: false });
      this.props.toastContext.enqueueToast('Error loading player engine. Old browser?', ToastLevels.ERROR);
      console.error(e);
      return;
    }

    await yieldToMain();

    // Get debug from location.search
    const searchParams = new URLSearchParams(window.location.search);
    const debug = searchParams.get('debug');
    // Create all the players. Players will set up IDBFS mount points.
    // Yield after MIDIPlayer (_tp_init initializes FluidSynth + 4 OPL3 chips) so early taps can run.
    const midiPlayer = new MIDIPlayer(this.chipCore, audioCtx.sampleRate, bufferSize, debug);
    await yieldToMain();

    const players = [
      midiPlayer,
      ...[
        GMEPlayer,
        XMPPlayer,
        V2MPlayer,
        N64Player,
        GSFPlayer,
        MDXPlayer,
        VGMPlayer,
        SIDPlayer,
      ].map(P => new P(this.chipCore, audioCtx.sampleRate, bufferSize, debug)),
    ];
    const initialSilence = this.props.userContext?.settings?.silenceDuration ?? -1;
    players.forEach(p => {
      p.audioNode = this.playerNode;
      p.setSilenceDuration(initialSilence);
    });
    this.players = players;
    this.midiPlayer = midiPlayer;

    // Set up the central audio processing callback. This is where the magic happens.
    playerNode.onaudioprocess = (e) => {
      const channels = [];
      for (let i = 0; i < e.outputBuffer.numberOfChannels; i++) {
        const chData = e.outputBuffer.getChannelData(i);
        chData.fill(0);
        channels.push(chData);
      }
      for (let player of players) {
        if (player.stopped) continue;
        player.processAudio(channels);
      }
    }

    // Create localFilesManager before performing the syncfs.
    this.localFilesManager = new LocalFilesManager(this.chipCore.FS, 'local');

    this.sequencer = new Sequencer(players, this.localFilesManager, () => this.props.userContext.settings);
    this.sequencer.setRepeat(this.state.repeat);
    this.sequencer.setShuffle(this.state.shuffle);
    this.sequencer.on('sequencerStateUpdate', this.handleSequencerStateUpdate);
    this.sequencer.on('playerError', (message) => this.props.toastContext.enqueueToast(message, ToastLevels.ERROR));

    await yieldToMain();

    // Populate all mounted IDBFS file systems from IndexedDB.
    const fsReady = new Promise(resolve => {
      this.chipCore.FS.syncfs(true, (err) => {
        if (err) {
          console.log('Error populating FS from indexeddb.', err);
        }
        players.forEach(player => player.handleFileSystemReady());
        this.updateLocalFiles();
        this.setState({ loadingLocalFiles: false });
        resolve();
      });
    });

    // TODO: Move to separate processUrlParams method.
    const urlParams = new URLSearchParams(window.location.search);
    // The server will read the ?play=... param and inject values in the __chipConfig object.
    if (window.__chipConfig?.songPath) {
      // Treat play params as "transient command" and strip them after starting playback.
      // See comment in Browse.js for more about why a sticky play param is not a good idea.
      const playPath = window.__chipConfig?.songPath;
      const playUrl = window.__chipConfig?.songUrl;
      const subtuneParam = urlParams.get('subtune');
      const subtune = subtuneParam ? parseInt(subtuneParam, 10) : 0;
      const tParam = urlParams.get('t');
      const time = tParam ? parseInt(tParam, 10) : 0;
      urlParams.delete('play');
      urlParams.delete('subtune');
      urlParams.delete('t');
      const qs = urlParams.toString();
      const search = qs ? `?${qs}` : '';
      // Navigate to song's containing folder. History comes from withRouter().
      const dirname = pathe.dirname(playPath);
      Promise.all([this.fetchDirectory(dirname), fsReady]).then(() => {
        const browseHref = dirname.replaceAll('%', '%25').replaceAll('#', '%23');
        this.props.history.replace(`${pathJoin('/browse', browseHref)}${search}`);
        const dirContext = this.playContexts[dirname] || [];
        const index = dirContext.findIndex(song => song.path === playPath);

        if (index !== -1) {
          this.playContext(dirContext, index, subtune);
        } else if (playUrl) {
          this.playContext([{ path: playPath, href: playUrl }], 0, subtune);
        }

        if (time) {
          setTimeout(() => {
            if (this.sequencer.getPlayer()) {
              this.sequencer.getPlayer().seekMs(time);
            }
          }, 100);
        }
      });
    }

    this.setState({ loading: false });
  }

  componentWillUnmount() {
    cancelAnimationFrame(this.initChipCoreRaf);
    clearTimeout(this.initChipCoreTimer);
    clearTimeout(this.loadingTimer);
    clearTimeout(this.playbackTimer);
    this.headphoneConvolver?.dispose();
  }

  componentDidUpdate(prevProps) {
    const prevSilence = prevProps.userContext?.settings?.silenceDuration;
    const currSilence = this.props.userContext?.settings?.silenceDuration;
    if (prevSilence !== currSilence && this.players) {
      this.players.forEach(p => p.setSilenceDuration(currSilence ?? -1));
    }

    const prevHeadphoneMode = prevProps.userContext?.settings?.headphoneMode ?? DEFAULT_HEADPHONE_MODE;
    const currHeadphoneMode = this.props.userContext?.settings?.headphoneMode ?? DEFAULT_HEADPHONE_MODE;
    const prevHeadphoneMix = prevProps.userContext?.settings?.headphoneMix ?? DEFAULT_HEADPHONE_MIX;
    const currHeadphoneMix = this.props.userContext?.settings?.headphoneMix ?? DEFAULT_HEADPHONE_MIX;
    if (prevHeadphoneMode !== currHeadphoneMode) {
      this.applyHeadphoneSettings(currHeadphoneMode, currHeadphoneMix);
    } else if (prevHeadphoneMix !== currHeadphoneMix) {
      this.headphoneConvolver?.setMix(currHeadphoneMix);
    }

    if (prevProps.location?.pathname !== this.props.location?.pathname && this.state.theaterMode) {
      const { updateSettings } = this.props.userContext;
      updateSettings({ showVisualizer: false });
    }
  }

  attachMediaKeyHandlers() {
    if ('mediaSession' in navigator) {
      console.log('Attaching Media Key event handlers.');

      // Limitations of MediaSession: there must always be an active audio element.
      // See https://bugs.chromium.org/p/chromium/issues/detail?id=944538
      //     https://github.com/GoogleChrome/samples/issues/637
      // Chrome seems to require volume > 0 to enable the session.
      this.mediaSessionAudio = document.createElement('audio');
      this.mediaSessionAudio.src = BASE_URL + '/silence-5sec.mp3';
      this.mediaSessionAudio.loop = true;
      this.mediaSessionAudio.volume = 0.01;

      navigator.mediaSession.setActionHandler('play', () => this.togglePause());
      navigator.mediaSession.setActionHandler('pause', () => this.togglePause());
      navigator.mediaSession.setActionHandler('previoustrack', () => this.sequencer?.prevSong());
      navigator.mediaSession.setActionHandler('nexttrack', () => this.sequencer?.nextSong());
      navigator.mediaSession.setActionHandler('seekbackward', () => this.seekRelative(-5000));
      navigator.mediaSession.setActionHandler('seekforward', () => this.seekRelative(5000));
    }

    window.addEventListener('keydown', (e) => {
      // Keyboard shortcuts: tricky to get it just right and keep the browser behavior intact.
      // The order of switch-cases matters. More privileged keys appear at the top.
      // More restricted keys appear at the bottom, after various input focus states are filtered out.
      if (e.ctrlKey || e.metaKey) return; // avoid browser keyboard shortcuts

      switch (e.key) {
        case 'Escape':
          if (this.state.theaterMode) {
            this.setState({ theaterMode: false });
            e.preventDefault();
          }
          if (this.state.metadataText) {
            this.setState({ metadataText: null });
          }
          this.setState({ showInfo: false });
          e.target.blur();
          break;
        default:
      }

      if (e.defaultPrevented) return; // handled by component (e.g. type-ahead in Browse)
      if (e.target.tagName === 'INPUT' && e.target.type === 'text') return; // text input has focus

      if (e.shiftKey && (e.key === 'M' || e.key === 'm')) {
        this.setState(s => ({ metadataText: s.metadataText ? null : getDomMetadataText() }));
        e.preventDefault();
        return;
      }

      switch (e.key) {
        case ' ':
          this.togglePause();
          e.preventDefault();
          break;
        case '-':
          this.setSpeedRelative(-0.1);
          break;
        case '_':
          this.setSpeedRelative(-0.01);
          break;
        case '=':
          this.setSpeedRelative(0.1);
          break;
        case '+':
          this.setSpeedRelative(0.01);
          break;
        default:
      }

      if (e.target.tagName === 'INPUT' && e.target.type === 'range') return; // a range slider has focus

      switch (e.key) {
        case 'ArrowLeft':
          this.seekRelative(-5000);
          e.preventDefault();
          break;
        case 'ArrowRight':
          this.seekRelative(5000);
          e.preventDefault();
          break;
        default:
      }
    });
  }

  updateMediaSessionPositionState() {
    if (!('mediaSession' in navigator) || !this.sequencer?.getPlayer()) return;

    const duration = this.state.durationMs || 0;
    const position = this.sequencer.getPlayer().getPositionMs();
    const positionState = {
      duration: duration / 1000,
      position: Math.min(position, duration) / 1000,
      playbackRate: this.sequencer.getPlayer().getTempo(),
    }
    navigator.mediaSession.setPositionState(positionState);
  }

  async playContext(context, index = 0, subtune = 0) {
    if (!this.sequencer) {
      await this.ensureChipCore();
      if (!this.sequencer) return;
    }
    this.sequencer.playContext(context, index, subtune);
  }


  handleSequencerStateUpdate(sequencerState) {
    const { ejected } = sequencerState;
    console.debug('App.handleSequencerStateUpdate(ejected=%s)', ejected);

    if (ejected) {
      clearTimeout(this.loadingTimer);
      this.loadingTimer = null;
      clearTimeout(this.playbackTimer);
      this.setState(INITIAL_PLAYBACK_STATE);
      // TODO: Disabled to support scroll restoration.
      // updateQueryString({ play: undefined });

      if ('mediaSession' in navigator) {
        this.mediaSessionAudio.pause();

        navigator.mediaSession.playbackState = 'none';
        if ('MediaMetadata' in window) {
          navigator.mediaSession.metadata = new window.MediaMetadata({});
        }
      }
    } else {
      const nextState = { ...sequencerState };

      if (sequencerState.songLoading === true) {
        clearTimeout(this.playbackTimer);
        if (!this.state.showLoading && !this.loadingTimer) {
          this.loadingTimer = setTimeout(() => {
            this.loadingTimer = null;
            if (this.state.songLoading) {
              this.setState({ showLoading: true });
            }
          }, LOADING_DELAY_MS);
        }
      } else if (sequencerState.songLoading === false) {
        clearTimeout(this.loadingTimer);
        this.loadingTimer = null;
        nextState.showLoading = false;
      }

      if (sequencerState.songId && sequencerState.songId !== this.state.songId) {
        const { songId } = sequencerState;
        clearTimeout(this.playbackTimer);
        this.playbackTimer = setTimeout(() => {
          // If still playing this song after 5 seconds, log a playback.
          if (this.state.songId === songId) {
            postWithOptionalAuth(this.props.userContext.user, `${API_BASE}/playback`, { songId, durationMs: 5000 });
            const { metadata, subtune, durationMs, songPath } = this.state;
            const { title } = titlesFromMetadata(metadata || {});
            logPlaySong({
              songId,
              songPath,
              title: title || metadata?.title,
              artist: metadata?.artist,
              game: metadata?.game,
              system: metadata?.system,
              subtune,
              durationMs,
              playbackSource: songPath?.startsWith('local/') ? 'local' : 'catalog',
            });
          }
        }, 5000);
      }

      if ('mediaSession' in navigator) {
        if ('paused' in sequencerState) {
          if (sequencerState.paused) {
            this.mediaSessionAudio.pause();
          } else {
            this.mediaSessionAudio.play();
          }
        }

        if ('MediaMetadata' in window && sequencerState.metadata) {
          const { metadata } = sequencerState;
          navigator.mediaSession.metadata = new window.MediaMetadata({
            title: metadata.title || metadata.formatted?.title,
            artist: metadata.artist || metadata.formatted?.subtitle,
            album: metadata.game,
            artwork: metadata.imageUrl ? [{ src: metadata.imageUrl, sizes: '512x512' }] : [],
          });
        }

        if ('durationMs' in sequencerState || 'positionMs' in sequencerState || 'tempo' in sequencerState) {
          this.updateMediaSessionPositionState();
        }
      }

      if ('infoTexts' in nextState) {
        nextState.showInfo = this.state.showInfo && nextState.infoTexts.length > 0;
      }
      this.setState(nextState);
    }
  }

  togglePause() {
    if (this.state.ejected || this.state.songLoading || !this.sequencer?.getPlayer()) return;

    const paused = this.sequencer.getPlayer().togglePause();
    if ('mediaSession' in navigator) {
      if (paused) {
        this.mediaSessionAudio.pause();
      } else {
        this.mediaSessionAudio.play();
      }
    }
    this.setState({ paused: paused });
  }

  handleAuditionChord(pitches, isNoteOn) {
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume();
    }
    if (!this.midiPlayer) return;
    if (isNoteOn) {
      this.midiPlayer.auditionNoteOn(pitches);
    } else {
      this.midiPlayer.auditionNoteOff(pitches);
    }
  }

  handleTimeSliderDrag(scrubPositionMs) {
    this.visualizerRef.current?.setScrubPositionMs(scrubPositionMs);
  }

  handleTimeSliderChange(event) {
    if (!this.sequencer?.getPlayer()) return;

    const pos = event.target ? event.target.value : event;
    const seekMs = Math.floor(pos * this.state.durationMs);

    this.seekRelativeInner(seekMs);

    if (REPLACE_STATE_ON_SEEK) {
      const urlParams = new URLSearchParams(window.location.search);
      urlParams.set('t', seekMs);
      const stateUrl = '?' + urlParams.toString()
        .replace(/%20/g, '+')
        .replace(/%2F/g, '/');
      window.history.replaceState(null, '', stateUrl);
    }
  }

  seekRelative(ms) {
    if (!this.sequencer?.getPlayer()) return;

    const durationMs = this.state.durationMs;
    const seekMs = clamp(this.sequencer.getPlayer().getPositionMs() + ms, 0, durationMs);

    this.seekRelativeInner(seekMs);
  }

  seekRelativeInner(seekMs) {
    this.sequencer.getPlayer().seekMs(seekMs);
    this.setState({
      positionMs: seekMs, // Smooth
    });
    setTimeout(() => {
      if (this.sequencer.getPlayer().isPlaying()) {
        this.setState({
          positionMs: this.sequencer.getPlayer().getPositionMs(), // Accurate
        });
        this.updateMediaSessionPositionState();
      }
    }, 100);
  }

  handleSetVoiceMask(voiceMask) {
    if (!this.sequencer?.getPlayer()) return;

    this.sequencer.getPlayer().setVoiceMask(voiceMask);
    this.setState({ voiceMask: [...voiceMask] });
  }

  handleTempoChange(event) {
    if (!this.sequencer?.getPlayer()) return;

    const value = parseFloat((event.target ? event.target.value : event)) || 1.0;
    this.sequencer.getPlayer().setTempo(value);
    this.setState({
      tempo: value
    });
    this.updateMediaSessionPositionState();

    const { settings, updateSettings } = this.props.userContext;
    const persistedKey = 'tempo';
    if (settings[persistedKey] != null) {
      updateSettings({ [persistedKey]: value });
    }
  }

  handleParamChange(id, value) {
    if (!this.sequencer?.getPlayer()) return;
    const player = this.sequencer.getPlayer();
    player.setParameter(id, value);
    this.setState(prevState => ({
      paramValues: { ...prevState.paramValues, [id]: value },
    }));

    const { settings, updateSettings } = this.props.userContext;
    const persistedKey = `${player.playerKey}.${id}`;
    if (settings[persistedKey] != null) {
      updateSettings({ [persistedKey]: value });
    }
    if (id === 'clearusersoundfonts' && settings['midi.soundfont']?.startsWith('user/')) {
      this.handlePinParam('midi.soundfont');
    }
  }

  handlePinParam(persistedKey, currentValue) {
    const { settings, replaceSettings } = this.props.userContext;
    const newSettings = { ...settings };

    if (newSettings[persistedKey] != null) {
      delete newSettings[persistedKey];
    } else {
      newSettings[persistedKey] = currentValue;
    }

    replaceSettings(newSettings);
  }

  setSpeedRelative(delta) {
    if (!this.sequencer?.getPlayer()) return;

    const tempo = clamp(this.state.tempo + delta, 0.1, 2);
    this.sequencer.getPlayer().setTempo(tempo);
    this.setState({
      tempo: tempo
    });
    this.updateMediaSessionPositionState();
  }

  handleShufflePlay(path, customContext) {
    if (path === 'favorites') {
      this.playContext(shuffle(this.props.userContext.favesContext));
    } else if (path === 'local') {
      this.playContext(shuffle(this.playContexts['local']));
    } else if (path === 'top') {
      this.playContext(shuffle(customContext || this.playContexts['top'] || []));
    } else {
      // This is more like a synthetic recursive shuffle.
      // Response of this API is an array of { path, href } objects.
      fetch(`${API_BASE}/shuffle?path=${encodeURIComponent(path)}&limit=100`)
        .then(response => response.json())
        .then(json => json.items)
        .then(items => this.playContext(items));
    }
  }

  handleCycleShuffle() {
    const shuffle = (this.state.shuffle + 1) % NUM_SHUFFLE_MODES;
    this.setState({ shuffle });
    this.sequencer?.setShuffle(shuffle);
  }

  handleSongClick(song, context, index) {
    return (e) => {
      e.preventDefault();
      if (context) {
        this.playContext(context, index);
      } else if (song) {
        this.playContext([song]);
      }
    }
  }

  handleVolumeChange(volume) {
    this.setState({ volume });
    this.gainNode.gain.value = Math.max(0, Math.min(2, volume * 0.01));
  }

  handleCycleRepeat() {
    // TODO: Handle dropped file repeat
    const repeat = (this.state.repeat + 1) % NUM_REPEAT_MODES;
    this.setState({ repeat });
    this.sequencer?.setRepeat(repeat);
  }

  toggleInfo() {
    this.setState({
      showInfo: !this.state.showInfo,
    });
  }

  directoryListingToContext(items) {
    return items
      .filter(item => item.type === 'file')
      .map(item => ({ path: item.path, href: item.href }));
  }

  fetchDirectory(path) {
    const slashPath = pathJoin('/', path);
    return fetch(`${API_BASE}/browse?path=${encodeURIComponent(slashPath)}`)
      .then(response => response.json())
      .then(items => {
        this.playContexts[path] = this.directoryListingToContext(items);
        items.forEach(item => {
          // Convert timestamp 1704067200 to ISO date 2024-01-01; leave blank when null
          item.mtime = item.mtime ? new Date(item.mtime * 1000).toISOString().split('T')[0] : '';
          item.name = item.path.split('/').pop();
          if (item.type === 'directory') {
            // XXX: Escape immediately: the escaped URL is considered canonical.
            //      The URL must be decoded for display from here on out.
            const href = item.path.replaceAll('%', '%25').replaceAll('#', '%23');
            item.href = pathJoin('/browse', href);
          }
        });

        if (path !== '') { // No '..' at top level browse path.
          // Use substring, not slice, to pass through strings that don't contain any '/'.
          const parentPath = path.substring(0, path.lastIndexOf('/'));
          items.unshift({
            type: 'directory',
            path: parentPath,
            href: pathJoin('/browse', parentPath),
            name: '..',
          });
        }

        const directories = {
          ...this.state.directories,
          [path]: items,
        };
        this.setState({ directories });
      });
  }

  getCurrentSongLink(withSubtune = false) {
    if (!this.state.songId) return null;

    let link = BASE_URL + '/?play=' + this.state.songId;
    if (withSubtune) {
      const subtune = this.sequencer?.getSubtune();
      if (subtune !== 0) {
        link += '&subtune=' + subtune;
      }
    }
    return link;
  }

  updateLocalFiles() {
    const localFiles = this.localFilesManager.readAll();
    // Convert timestamp 1704067200 to ISO date 2024-01-01
    localFiles.forEach(item => item.mtime = new Date(item.mtime * 1000).toISOString().split('T')[0]);
    this.playContexts['local'] = localFiles.map(item => ({ path: item.path }));
    this.setState({ localFiles });
  }

  handleFiles = async (files) => {
    await this.ensureChipCore();
    if (!this.chipCore) return;
    const promises = files.map(async file => {
      const data = await file.arrayBuffer();
      const ext = pathe.extname(file.name).toLowerCase().substring(1);
      if (ext === 'sf2') {
        // Handle dropped Soundfont
        if (!this.midiPlayer) {
          throw new Error('MIDIPlayer has not been created - unable to load SoundFont.');
        } else if (files.length !== 1) {
          throw new Error('Soundfonts must be added one at a time, separate from other files.');
        }
        const sf2Path = `user/${file.name}`;
        await ensureEmscFileWithData(this.chipCore, `${SOUNDFONT_MOUNTPOINT}/${sf2Path}`, new Uint8Array(data), /*forceWrite=*/true);
        this.midiPlayer.updateSoundfontParamDefs();
        this.midiPlayer.setParameter('soundfont', sf2Path, /*isTransient=*/false);
        this.props.userContext.updateSettings({ 'midi.soundfont': sf2Path });
        if (this.sequencer?.getPlayer() === this.midiPlayer) {
          this.setState({
            paramDefs: this.midiPlayer.getParamDefs(),
            paramValues: this.midiPlayer.getParamValues(),
          });
        }
        return 0;
      } else if (FORMATS.includes(ext)) {
        // Handle dropped song file
        this.localFilesManager.write(pathe.join('local', file.name), data);
        return 1;
      }
      throw new Error(`The file format ".${ext}" was not recognized.`);
    });

    Promise.allSettled(promises).then(results => {
      const numSongsAdded = results
        .filter(result => result.status === 'fulfilled')
        .reduce((acc, result) => acc + result.value, 0);
      if (numSongsAdded > 0) {
        const currContextIsLocalFiles = this.sequencer?.getCurrContext() === this.playContexts['local'];
        this.updateLocalFiles();
        this.props.history.push('/local');
        if (currContextIsLocalFiles) this.sequencer.context = this.playContexts['local'];
        this.forceUpdate();
      }
      // Display all rejection reasons with duplicate reasons removed.
      results.filter(result => result.status === 'rejected')
        .map(result => ({ ...result, reason: result.reason instanceof Error ? result.reason.message : result.reason }))
        .reduce((acc, result) => acc.includes(result.reason) ? acc : [ ...acc, result.reason ], [])
        .forEach((reason, i) => setTimeout(() => this.props.toastContext.enqueueToast(reason, ToastLevels.ERROR), i * 1500));
    });
  }

  onDrop = (droppedFiles) => {
    this.handleFiles(droppedFiles);
  };

  handleLocalFileDelete = (filePaths) => {
    if (!Array.isArray(filePaths)) filePaths = [filePaths];
    const currContextIsLocalFiles = this.sequencer?.getCurrContext() === this.playContexts['local'];
    let currIndexWasDeleted = false;
    filePaths.forEach(filePath => {
      const deleted = this.localFilesManager.delete(filePath);

      if (deleted && currContextIsLocalFiles) {
        const index = this.playContexts['local'].findIndex(song => song.path === filePath);
        if (index === this.sequencer.currIdx) currIndexWasDeleted = true;
        if (index <= this.sequencer.currIdx) {
          this.sequencer.currIdx--;
        }
      }
    });

    this.updateLocalFiles();
    if (currContextIsLocalFiles) this.sequencer.context = this.playContexts['local'];
    if (currIndexWasDeleted)     this.sequencer.nextSong();
  }

  handleCopyLink = (url) => {
    navigator.clipboard.writeText(url);
    this.props.toastContext.enqueueToast('Copied song link to clipboard.', ToastLevels.INFO);
  }

  handleToggleSettings = (e) => {
    const { settings, updateSettings } = this.props.userContext;
    const showPlayerSettings = settings?.showPlayerSettings;
    updateSettings({ showPlayerSettings: !showPlayerSettings });
  }

  handleToggleTheaterMode = () => {
    this.setState(prevState => ({
      theaterMode: !prevState.theaterMode,
    }));
  }

  render() {
    const metadata = this.state.metadata;
    const { title, subtitle } = titlesFromMetadata(metadata);
    const { imageUrl } = metadata;
    const currContext = this.sequencer?.getCurrContext();
    const currIdx = this.sequencer?.getCurrIdx();
    const search = { search: window.location.search };
    const { settings } = this.props.userContext;
    const showPlayerSettings = settings?.showPlayerSettings;
    const showVisualizer = settings?.showVisualizer;
    const midiData = (
      (this.state.songPath && /\.(mid|midi|smf)$/i.test(this.state.songPath)) ||
      this.sequencer?.getPlayer()?.fileExtensions?.includes('mid')
    ) ? this.state.songBuffer : null;
    const isMidi = Boolean(midiData);
    const activeTheaterMode = Boolean(isMidi && this.state.theaterMode && showVisualizer);

    return (
      <Dropzone
        disableClick
        style={{}} // Required to clear Dropzone styles
        onDrop={this.onDrop}>{dropzoneProps => (
        <div className="App">
          <DropMessage dropzoneProps={dropzoneProps}/>
          <MessageBox showInfo={this.state.showInfo}
                      infoTexts={this.state.infoTexts}
                      toggleInfo={this.toggleInfo}/>
          <MessageBox showInfo={Boolean(this.state.metadataText)}
                      infoTexts={[this.state.metadataText || '']}
                      toggleInfo={() => this.setState({ metadataText: null })}/>
          <Toast/>
          <AppHeader/>
          <div className={`App-main ${activeTheaterMode ? 'theater-mode' : ''} ${showPlayerSettings ? 'has-settings' : ''}`}>
            <div className="App-main-inner">
              <div className="tab-container">
                <NavLink className="tab" activeClassName="tab-selected" to={{ pathname: "/", ...search }}
                         exact>Search</NavLink>
                <NavLink className="tab" activeClassName="tab-selected"
                         to={{ pathname: "/browse", ...search }}>Browse</NavLink>
                <NavLink className="tab" activeClassName="tab-selected"
                         to={{ pathname: "/favorites", ...search }}>Favorites</NavLink>
                <NavLink className="tab" activeClassName="tab-selected"
                         to={{ pathname: "/local", ...search }}>Local</NavLink>
                <NavLink className="tab" activeClassName="tab-selected"
                         to={{ pathname: "/top", ...search }}>Top</NavLink>
                {/* this.sequencer?.players?.map((p, i) => `p${i}:${p.stopped?'off':'on'}`).join(' ') */}
                <button className={`tab tab-settings ${showPlayerSettings ? 'tab-selected' : ''}`}
                        onClick={this.handleToggleSettings}>Settings</button>
              </div>
              <div className="App-main-content-and-settings">
              <div className="App-main-content-area"
                   ref={this.contentAreaRef}>
                <Switch>
                  <Route path="/top" render={() => (
                    <TopCharts
                      scrollContainerRef={this.contentAreaRef}
                      handleShufflePlay={this.handleShufflePlay}
                      onSongClick={this.handleSongClick}
                      currContext={currContext}
                      currIdx={currIdx}
                      loadingSongPath={this.state.showLoading ? this.state.loadingSongPath : null}/>
                  )}/>
                  <Route path="/favorites" render={() => (
                    <Favorites
                      scrollContainerRef={this.contentAreaRef}
                      handleShufflePlay={this.handleShufflePlay}
                      onSongClick={this.handleSongClick}
                      currContext={currContext}
                      currIdx={currIdx}
                      loadingSongPath={this.state.showLoading ? this.state.loadingSongPath : null}
                      listRef={this.listRef}/>
                  )}/>
                  <Route path="/browse/:browsePath*" render={({ history, match, location }) => {
                    // Undo the react-router-dom double-encoded % workaround - see DirectoryLink.js
                    const browsePath = match.params?.browsePath?.replace('%25', '%') || '';
                    return (
                      this.contentAreaRef.current &&
                      <Browse currContext={currContext}
                              currIdx={currIdx}
                              loadingSongPath={this.state.showLoading ? this.state.loadingSongPath : null}
                              history={history}
                              locationKey={location.key}
                              browsePath={browsePath}
                              listing={this.state.directories[browsePath]}
                              playContext={this.playContexts[browsePath]}
                              fetchDirectory={this.fetchDirectory}
                              onSongClick={this.handleSongClick}
                              handleShufflePlay={this.handleShufflePlay}
                              scrollContainerRef={this.contentAreaRef}
                              listRef={this.listRef}
                      />
                    );
                  }}/>
                  <Route path="/local" render={() => (
                    <LocalFiles
                      loading={this.state.loadingLocalFiles}
                      onAddFiles={this.handleFiles}
                      handleShufflePlay={this.handleShufflePlay}
                      onSongClick={this.handleSongClick}
                      onDelete={this.handleLocalFileDelete}
                      playContext={this.playContexts['local']}
                      currContext={currContext}
                      currIdx={currIdx}
                      loadingSongPath={this.state.showLoading ? this.state.loadingSongPath : null}
                      listing={this.state.localFiles}/>
                  )}/>
                  {/* Catch-all route */}
                  <Route render={({history, location}) => (
                    <Search
                      history={history}
                      location={location}
                      currContext={currContext}
                      currIdx={currIdx}
                      loadingSongPath={this.state.showLoading ? this.state.loadingSongPath : null}
                      onSongClick={this.handleSongClick}
                      scrollContainerRef={this.contentAreaRef}
                      listRef={this.listRef}
                    >
                      {/*{this.state.loading && <p>Loading player engine...</p>}*/}
                      <Announcements/>
                    </Search>
                  )}/>
                </Switch>
              </div>
                { showPlayerSettings &&
                <div className="App-main-content-area settings">
                  <Settings
                    ejected={this.state.ejected}
                    tempo={this.state.tempo}
                    voiceMask={this.state.voiceMask}
                    voiceGroups={this.state.voiceGroups}
                    onVoiceMaskChange={this.handleSetVoiceMask}
                    onTempoChange={this.handleTempoChange}
                    paramDefs={this.state.paramDefs}
                    paramValues={this.state.paramValues}
                    onParamChange={this.handleParamChange}
                    onPinParam={this.handlePinParam}
                    persistedSettings={settings}
                    sequencer={this.sequencer}
                    headphoneLoading={this.state.headphoneLoading}
                  />
                </div>
                }
              </div>
            </div>
            {!isMobile.phone && !this.state.loading && !!this.chipCore &&
              <Visualizer ref={this.visualizerRef}
                          audioCtx={this.audioCtx}
                          sourceNode={this.playerNode}
                          chipCore={this.chipCore}
                          paused={this.state.paused}
                          songPath={this.state.songPath}
                          midiData={midiData}
                          getCurrentPositionMs={() => this.sequencer?.getPlayer()?.getPositionMs() || 0}
                          getPlaybackRate={() => this.sequencer?.getPlayer()?.getTempo?.() || 1.0}
                          getIsPlaying={() => this.sequencer?.getPlayer()?.isPlaying() ?? false}
                          voiceMask={this.state.voiceMask}
                          sequencer={this.sequencer}
                          visible={Boolean(showVisualizer)}
                          theaterMode={activeTheaterMode}
                          onToggleTheaterMode={this.handleToggleTheaterMode}
                          onAuditionChord={this.handleAuditionChord}/>}
          </div>
          <AppFooter
            currentSongDurationMs={this.state.durationMs}
            currentSongNumSubtunes={this.state.numSubtunes}
            currentSongSubtune={this.state.subtune}
            ejected={this.state.ejected}
            songLoading={this.state.songLoading}
            showLoading={this.state.showLoading}
            loadingSongPath={this.state.loadingSongPath}
            getCurrentSongLink={this.getCurrentSongLink}
            handleCopyLink={this.handleCopyLink}
            handleCycleRepeat={this.handleCycleRepeat}
            handleCycleShuffle={this.handleCycleShuffle}
            handleTempoChange={this.handleTempoChange}
            handleTimeSliderChange={this.handleTimeSliderChange}
            handleTimeSliderDrag={this.handleTimeSliderDrag}
            handleVolumeChange={this.handleVolumeChange}
            imageUrl={imageUrl}
            infoTexts={this.state.infoTexts}
            md5={this.state.md5}
            paused={this.state.paused}
            repeat={this.state.repeat}
            shuffle={this.state.shuffle}
            sequencer={this.sequencer}
            songId={this.state.songId}
            songPath={this.state.songPath}
            songUrl={this.state.songUrl}
            subtitle={subtitle}
            tempo={this.state.tempo}
            title={title}
            toggleInfo={this.toggleInfo}
            togglePause={this.togglePause}
            volume={this.state.volume}
          />
        </div>
      )}</Dropzone>
    );
  }
}

// TODO: convert App to a function component and remove this.
// Inject contexts as props since class components only support a single context.
const AppWithContext = (props) => {
  const userContext = useContext(UserContext);
  const toastContext = useContext(ToastContext);
  return (<App {...props} userContext={userContext} toastContext={toastContext} />);
}

export default withRouter(AppWithContext);
