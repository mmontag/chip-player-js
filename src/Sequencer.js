import axios from 'redaxios';
import autoBind from 'auto-bind';
import EventEmitter from 'events';
import shuffle from 'lodash/shuffle';

export const REPEAT_OFF = 0;
export const REPEAT_ALL = 1;
export const REPEAT_ONE = 2;
export const NUM_REPEAT_MODES = 3;
export const REPEAT_LABELS = ['Off', 'All', 'One'];

export const SHUFFLE_OFF = 0;
export const SHUFFLE_ON = 1;
export const NUM_SHUFFLE_MODES = 2;
export const SHUFFLE_LABELS = ['Off', 'On '];
const ERROR_DELAY_MS = 1000;

export default class Sequencer extends EventEmitter {
  constructor(players, localFilesManager, getSettings) {
    super();
    autoBind(this);

    this.player = null;
    this.players = players;
    this.localFilesManager = localFilesManager;
    this.getSettings = getSettings;

    this.currIdx = 0;
    this.context = null;
    this.currSongPath = null;
    this.currSongUrl = null;
    this.songLoading = false;
    this.loadingSongPath = null;
    this.shuffle = SHUFFLE_OFF;
    this.shuffleOrder = [];
    this.repeat = REPEAT_OFF;
    this.playerErrorAdvanceTimer = null;
    this.currSongBuffer = null;

    this.players.forEach(player => {
      player.on('playerStateUpdate', state => {
        if (player === this.player) this.handlePlayerStateUpdate(state);
      });
      player.on('playerError', error => {
        if (player === this.player) this.handlePlayerError(error);
      });
      player.on('playerSongEnd', () => {
        if (player === this.player) this.handlePlayerSongEnd();
      });
    });
  }

  eject() {
    this.currIdx = 0;
    this.context = null;
    this.currSongPath = null;
    this.currSongUrl = null;
    this.currSongBuffer = null;
    this.songLoading = false;
    this.loadingSongPath = null;
    if (this.player) {
      this.player.stop();
      this.player = null;
    }
    this.emit('sequencerStateUpdate', {
      songPath: null,
      songUrl: null,
      songBuffer: null,
      songLoading: false,
      loadingSongPath: null,
      ejected: true,
    });
  }

  isEjected() {
    return this.player === null;
  }

  handlePlayerSongEnd() {
    this.currSongPath = null;
    this.currSongUrl = null;
    this.currSongBuffer = null;
    this.songLoading = false;
    this.loadingSongPath = null;
    if (this.context) {
      this.nextSong();
    }
  }

  handlePlayerError(e) {
    this.songLoading = false;
    this.loadingSongPath = null;
    this.emit('playerError', e);
    if (this.context && this.player) {
      this.emit('sequencerStateUpdate', {
        songLoading: false,
        loadingSongPath: null,
        paused: true,
      });
      clearTimeout(this.playerErrorAdvanceTimer);
      this.playerErrorAdvanceTimer = setTimeout(this.nextSong, ERROR_DELAY_MS);
    } else {
      this.eject();
    }
  }

  handlePlayerStateUpdate(playerState) {
    if (this.playerErrorAdvanceTimer) {
      console.debug('Cancelling auto-advance due to playerState update.');
      clearTimeout(this.playerErrorAdvanceTimer);
      this.playerErrorAdvanceTimer = null;
    }

    this.songLoading = false;
    this.loadingSongPath = null;
    this.emit('sequencerStateUpdate', {
      songPath: this.currSongPath,
      songUrl: this.currSongUrl,
      songBuffer: this.currSongBuffer,
      songLoading: false,
      loadingSongPath: null,
      ejected: false,
      ...playerState,
    });
  }

  playContext(context, index = 0, subtune = 0) {
    if (!context || context.length === 0) {
      this.emit('playerError', 'No songs found to play.');
      return;
    }
    this.currIdx = index;
    this.context = context;
    if (this.shuffle === SHUFFLE_ON) {
      this.setShuffle(this.shuffle);
    }
    this.playCurrentSong(subtune);
  }

  playCurrentSong(subtune = 0) {
    this.playSong(this.context[this.getCurrIdx()], subtune);
  }

  setShuffle(shuff) {
    this.shuffle = shuff;
    if (this.shuffle === SHUFFLE_ON && this.context) {
      // Generate a new shuffle order.
      // Insert current play index at the beginning.
      this.shuffleOrder = [this.currIdx, ...shuffle(this.context.map((_, i) => i).filter(i => i !== this.currIdx))];
      this.currIdx = 0;
    } else if (this.shuffleOrder) {
      // Restore linear play sequence at current shuffle position.
      if (this.shuffleOrder[this.currIdx] !== null) {
        this.currIdx = this.shuffleOrder[this.currIdx];
      }
    }
  }

  setRepeat(repeat) {
    this.repeat = repeat;
    if (this.player) this.player.setLooping(repeat === REPEAT_ONE);
  }

  advanceSong(direction) {
    if (this.context == null) return;

    if (this.repeat !== REPEAT_ONE) {
      this.currIdx += direction;
    }

    if (this.currIdx < 0 || this.currIdx >= this.context.length) {
      if (this.repeat === REPEAT_ALL) {
        this.currIdx = (this.currIdx + this.context.length) % this.context.length;
        this.playCurrentSong();
      } else {
        console.debug('Sequencer.advanceSong(direction=%s) %s passed end of context length %s',
          direction, this.currIdx, this.context.length);
        this.eject();
      }
    } else {
      this.playCurrentSong();
    }
  }

  nextSong() {
    this.advanceSong(1);
  }

  prevSong() {
    this.advanceSong(-1);
  }

  playSubtune(subtune) {
    this.player.playSubtune(subtune);
  }

  prevSubtune() {
    const subtune = this.player.getSubtune() - 1;
    if (subtune < 0) return;
    this.playSubtune(subtune);
  }

  nextSubtune() {
    const subtune = this.player.getSubtune() + 1;
    if (subtune >= this.player.getNumSubtunes()) return;
    this.playSubtune(subtune);
  }

  getPlayer() {
    return this.player;
  }

  getCurrContext() {
    return this.context;
  }

  getCurrIdx() {
    return this.shuffle ? this.shuffleOrder[this.currIdx] : this.currIdx;
  }

  getCurrSongPath() {
    return this.currSongPath;
  }

  getCurrSongUrl() {
    return this.currSongUrl;
  }

  getSubtune() {
    return this.player.getSubtune();
  }

  playSong(song, subtune = 0) {
    const { path: filepath, href: songUrl = null } = song || {};

    this.currSongBuffer = null;
    if (this.player !== null) {
      this.player.stop();
    }

    if (!filepath) {
      this.emit('playerError', 'No song path provided.');
      return;
    }

    // Find a player that can play this filetype
    const ext = filepath.slice(filepath.lastIndexOf('.') + 1).toLowerCase();
    let player = this.players.find(p => p.canPlay(ext));
    if (!player) {
      this.emit('playerError', `The file format ".${ext}" was not recognized.`);
      return;
    }
    this.player = player;
    this.player.setLooping(this.repeat === REPEAT_ONE);
    const loadSignal = player.beginLoad();
    player.songUrl = songUrl;
    player.fetchCatalogMetadata(filepath, loadSignal);

    if (filepath.startsWith('local/')) {
      this.songLoading = true;
      this.loadingSongPath = filepath;
      this.emit('sequencerStateUpdate', {
        songLoading: true,
        loadingSongPath: filepath,
        paused: true,
      });
      const buffer = this.localFilesManager.read(filepath);
      this.currSongPath = filepath;
      this.currSongUrl = null;
      this.playSongBuffer(player, filepath, buffer, subtune, loadSignal);
    } else {
      if (!songUrl) {
        this.handlePlayerError(`Missing audio URL: ${filepath}`);
        return;
      }

      this.songLoading = true;
      this.loadingSongPath = filepath;
      this.emit('sequencerStateUpdate', {
        songLoading: true,
        loadingSongPath: filepath,
        paused: true,
      });

      // Fetch the song file (cancelable request)
      axios.get(songUrl, {
          responseType: 'arrayBuffer',
          // redaxios does not forward signal to fetch.
          fetch: (url, options) => fetch(url, { ...options, signal: loadSignal }),
        })
        .then(res => {
          if (loadSignal.aborted) return;
          this.currSongPath = filepath;
          this.currSongUrl = songUrl;
          this.playSongBuffer(player, filepath, res.data, subtune, loadSignal);
        })
        .catch(e => {
          if (loadSignal.aborted) return;
          console.error(e);
          this.handlePlayerError(`${e.message}: ${filepath}`);
        });
    }
  }

  playSongBuffer(player, filepath, buffer, subtune = 0, loadSignal = player.beginLoad()) {
    this.currSongBuffer = buffer;
    const uint8Array = new Uint8Array(buffer);
    const persistedSettings = this.getSettings();
    player.loadData(uint8Array, filepath, persistedSettings, subtune)
      .catch(e => {
        if (loadSignal.aborted) return;
        console.error(`Unable to play ${filepath}.`, e);
        this.handlePlayerError(`Unable to play ${filepath} (${e.message}).`);
      });
  }
}
