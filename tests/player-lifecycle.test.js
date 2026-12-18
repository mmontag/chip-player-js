import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'redaxios';
import Player from '../src/players/Player';
import SIDPlayer from '../src/players/SIDPlayer';
import MDXPlayer from '../src/players/MDXPlayer';
import N64Player from '../src/players/N64Player';
import GSFPlayer from '../src/players/GSFPlayer';
import VGMPlayer from '../src/players/VGMPlayer';
import XMPPlayer from '../src/players/XMPPlayer';

test('a new load and stopping invalidate previous player work', () => {
  const player = new Player({}, 44100);
  const first = player.beginLoad();
  const second = player.beginLoad();
  assert.equal(first.aborted, true);
  assert.equal(second.aborted, false);
  player.stop();
  assert.equal(second.aborted, true);
});

test('catalog metadata enriches player state and ignores superseded or stopped requests', async () => {
  const pending = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => new Promise(resolve => pending.push({ url, signal: options.signal, resolve }));
  try {
    const player = new Player({}, 44100);
    player.metadata = { title: 'Song' };
    player.infoTexts = ['Embedded'];
    const updates = [];
    player.on('playerStateUpdate', state => updates.push(state));

    // 1. Superseded before completion
    const firstSignal = player.beginLoad();
    player.fetchCatalogMetadata('dir/old.spc', firstSignal);
    const secondSignal = player.beginLoad();
    player.resume();
    player.fetchCatalogMetadata('dir/new.spc', secondSignal);
    assert.equal(pending[0].signal.aborted, true);
    assert.equal(pending[1].signal.aborted, false);

    pending[1].resolve(new Response(JSON.stringify({
      songId: 42,
      imageUrl: 'http://localhost:8080/catalog/dir/cover.png',
      infoTexts: ['Catalog text'],
      md5: 'abc',
    }), { status: 200 }));
    pending[0].resolve(new Response(JSON.stringify({
      songId: 1,
      imageUrl: 'http://localhost:8080/catalog/dir/old.png',
      infoTexts: ['Old text'],
      md5: 'old',
    }), { status: 200 }));
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], {
      metadata: { title: 'Song', imageUrl: 'http://localhost:8080/catalog/dir/cover.png' },
      infoTexts: ['Embedded', 'Catalog text'],
      md5: 'abc',
      songId: 42,
    });
    assert.deepEqual(player.getBasePlayerState().infoTexts, ['Embedded', 'Catalog text']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('late SID metadata cannot overwrite a newer song or publish after stop', async () => {
  const pending = [];
  const originalGet = axios.get;
  axios.get = () => new Promise(resolve => pending.push(resolve));
  try {
    const core = { _malloc: () => 0, _sid_stop() {} };
    const player = new SIDPlayer(core, 44100);
    const updates = [];
    player.on('playerStateUpdate', state => updates.push(state));
    player.getSidMetadata('old', player.beginLoad());
    player.getSidMetadata('new', player.beginLoad());
    pending[1]({ status: 200, data: { lengths: '2:00', name: 'New', author: 'B', copyright: '2' } });
    await new Promise(resolve => setImmediate(resolve));
    pending[0]({ status: 200, data: { lengths: '1:00', name: 'Old', author: 'A', copyright: '1' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(player.metadata.formatted.title, 'New');
    assert.equal(player.subtuneDurations[0], 120000);
    assert.equal(updates.length, 1);
    player.getSidMetadata('stopped', player.beginLoad());
    player.stop();
    pending[2]({ status: 200, data: { lengths: '3:00', name: 'Stopped' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(player.metadata.formatted.title, 'New');
    assert.equal(updates.length, 1); // stop does not emit an update, and late metadata is ignored
  } finally {
    axios.get = originalGet;
  }
});

test('stopping an MDX player while filesystem work is pending prevents opening the file', async () => {
  let syncCalls = 0;
  const calls = [];
  const core = {
    FS: { mkdirTree() {}, mount() {}, filesystems: { IDBFS: {} }, analyzePath: () => ({ exists: false }),
      writeFile() {}, syncfs() { syncCalls++; } },
    _malloc: () => 0, _mdx_create_context: () => 1, _mdx_set_rate() {}, _mdx_set_dir() {},
    _mdx_close() {}, ccall: name => { calls.push(name); return 0; },
  };
  const player = new MDXPlayer(core, 44100);
  const loading = player.loadData(new Uint8Array([1]), 'old.mdx', {});
  player.stop();
  await loading;
  assert.equal(syncCalls, 0);
  assert.deepEqual(calls, []);
});

test('muting a MIDI channel silences only the selected output', async () => {
  const { default: MIDIFilePlayer } = await import('../src/players/MIDIFilePlayer');
  for (const useWebMIDI of [false, true]) {
    const sent = [], silenced = [];
    const player = new MIDIFilePlayer({
      useWebMIDI,
      output: { send: (message, time) => sent.push({ message, time }) },
      synth: { panicChannel: channel => silenced.push(channel) },
    });
    player.lastSendTimestamp = 100;
    player.setChannelMute(3, true);
    assert.equal(player.channelMask[3], false);
    assert.deepEqual(silenced, useWebMIDI ? [] : [3]);
    assert.deepEqual(sent, useWebMIDI ? [
      { message: [0xb3, 64, 0], time: 110 },
      { message: [0xb3, 120, 0], time: 110 },
    ] : []);
    player.setChannelMute(3, false);
    assert.equal(player.channelMask[3], true);
    assert.equal(sent.length, useWebMIDI ? 2 : 0);
    assert.equal(silenced.length, useWebMIDI ? 0 : 1);
  }
});

for (const [PlayerClass, shutdown] of [[N64Player, '_n64_shutdown'], [GSFPlayer, '_gsf_shutdown']]) {
  test(`${PlayerClass.name} ignores a superseded filesystem load`, async () => {
    let syncCalls = 0;
    const calls = [];
    const core = {
      FS: { mkdirTree() {}, mount() {}, filesystems: { IDBFS: {} }, analyzePath: () => ({ exists: false }),
        writeFile() {}, syncfs() { syncCalls++; } },
      _malloc: () => 0, [shutdown]() {}, ccall: name => { calls.push(name); return 0; },
    };
    const player = new PlayerClass(core, 44100);
    const loading = player.loadData(new Uint8Array([1]), 'old', {});
    player.stop();
    await loading;
    assert.equal(syncCalls, 0);
    assert.deepEqual(calls, []);
  });
}

test('MDX checks cancellation again after audio context suspension', async () => {
  let release;
  const calls = [];
  const core = {
    FS: { mkdirTree() {}, mount() {}, filesystems: { IDBFS: {} }, analyzePath: () => ({ exists: true }) },
    _malloc: () => 0, _mdx_create_context: () => 1, _mdx_set_rate() {}, _mdx_set_dir() {},
    _mdx_close() {}, ccall: name => { calls.push(name); return null; },
  };
  const player = new MDXPlayer(core, 44100);
  player.muteAudioDuringCall = async (_node, fn) => {
    await new Promise(resolve => { release = resolve; });
    fn();
  };
  const loading = player.loadData(new Uint8Array([1]), 'old.mdx', {});
  await new Promise(resolve => setImmediate(resolve));
  player.stop();
  release();
  await loading;
  assert.deepEqual(calls, ['mdx_get_pdx_filename']);
});

test('sequencer ignores events and failed loads from superseded players', async () => {
  const { default: Sequencer } = await import('../src/Sequencer');
  let failOld;
  const old = Object.assign(new Player({}, 44100), {
    canPlay: ext => ext === 'old',
    loadData: () => new Promise((_, reject) => { failOld = reject; }),
  });
  const current = Object.assign(new Player({}, 44100), {
    canPlay: ext => ext === 'new',
    loadData: async () => {},
  });
  const sequencer = new Sequencer([old, current], { read: () => new Uint8Array([1]) }, () => ({}));
  const errors = [], updates = [];
  sequencer.on('playerError', error => errors.push(error));
  sequencer.on('sequencerStateUpdate', state => updates.push(state));
  sequencer.playSong({ path: 'local/first.old' });
  sequencer.playSong({ path: 'local/second.new' });
  const loadingUpdatesCount = updates.length;
  old.emit('playerStateUpdate', { metadata: { title: 'Old' } });
  old.emit('playerError', 'Old error');
  failOld(new Error('Old load failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, []);
  assert.equal(updates.length, loadingUpdatesCount);
  assert.equal(updates[loadingUpdatesCount - 1].songLoading, true);
  assert.equal(updates[loadingUpdatesCount - 1].loadingSongPath, 'local/second.new');
  assert.equal(sequencer.currSongPath, 'local/second.new');
});

test('superseded song requests cannot load after a later selection or ejection', async () => {
  const { default: Sequencer } = await import('../src/Sequencer');
  const originalFetch = globalThis.fetch;
  const requests = [];
  const loads = [];
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => requests.push({ url, signal: options.signal, resolve, reject }));
  const player = (key, extension) => Object.assign(new Player({}, 44100), {
    canPlay: ext => ext === extension,
    fetchCatalogMetadata: async () => ({}),
    loadData: async (_data, path) => { loads.push({ key, path }); },
  });
  const gme = player('gme', 'spc');
  const midi = player('midi', 'mid');
  const sequencer = new Sequencer([gme, midi], { read: () => new Uint8Array([1]) }, () => ({}));
  const respond = request => request.resolve(new Response(new Uint8Array([1]), { status: 200 }));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const songA = { path: 'a.spc', href: 'https://example.com/music/a.spc' };
  const songB = { path: 'b.mid', href: 'https://example.com/music/b.mid' };
  try {
    sequencer.playContext([songA]);
    sequencer.playSong(songB);
    sequencer.playSong(songA);
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[1].signal.aborted, true);
    assert.equal(requests[2].signal.aborted, false);
    assert.equal(requests[2].url, songA.href);
    assert.equal(gme.songUrl, songA.href);
    respond(requests[2]);
    await settle();
    // Resolve canceled fetches anyway to cover a response already in flight.
    respond(requests[1]);
    respond(requests[0]);
    await settle();
    assert.deepEqual(loads, [{ key: 'gme', path: 'a.spc' }]);
    assert.equal(sequencer.getPlayer(), gme);
    assert.equal(sequencer.getCurrSongPath(), 'a.spc');
    assert.equal(sequencer.getCurrSongUrl(), songA.href);

    sequencer.playSong(songB);
    sequencer.playSong({ path: 'local/a.spc' });
    assert.equal(requests[3].signal.aborted, true);
    respond(requests[3]);
    await settle();
    assert.deepEqual(loads, [{ key: 'gme', path: 'a.spc' }, { key: 'gme', path: 'local/a.spc' }]);
    assert.equal(sequencer.getCurrSongPath(), 'local/a.spc');
    assert.equal(sequencer.getCurrSongUrl(), null);

    sequencer.playContext([songB]);
    sequencer.nextSong();
    respond(requests[4]);
    await settle();
    assert.equal(sequencer.getPlayer(), null);
    assert.equal(loads.length, 2);

    const errors = [];
    sequencer.on('playerError', error => errors.push(error));
    sequencer.playSong(songB);
    sequencer.playSong({ path: 'local/a.spc' });
    requests[5].reject(new Error('stale failure'));
    await settle();
    assert.deepEqual(errors, []);
    sequencer.playSong(songB);
    requests[6].reject(new Error('network failure'));
    await settle();
    assert.deepEqual(errors, ['network failure: b.mid']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Web MIDI completes in the playback loop only after scheduled output', async () => {
  const { default: MIDIFilePlayer } = await import('../src/players/MIDIFilePlayer');
  const player = new MIDIFilePlayer({ useWebMIDI: true, output: { send() {} }, programChangeCb() {} });
  player.events = [{ subtype: 9, channel: 0, param1: 60, param2: 100, playTime: 1000 }];
  player.channelMask[0] = true;
  player.position = 0;
  player.elapsedTime = 980;
  player.lastProcessPlayTimestamp = performance.now();
  player.resume();
  assert.equal(player.processPlay(), 1); // the last note is queued ahead
  assert.equal(player.position, 1);
  player.elapsedTime = 1101;
  player.lastSendTimestamp = performance.now() + 50;
  assert.equal(player.processPlay(), 1); // queued output has not finished
  player.lastSendTimestamp = performance.now() - 101;
  assert.equal(player.processPlay(), 0);
  assert.equal(player.paused, true);
  assert.equal(player.processPlay(), 1); // no second completion
});

test('stopping or seeking Web MIDI before completion does not end the next song', async () => {
  const { default: MIDIFilePlayer } = await import('../src/players/MIDIFilePlayer');
  const player = new MIDIFilePlayer({ useWebMIDI: true, output: { send() {} }, programChangeCb() {} });
  player.events = [{ subtype: 9, channel: 0, param1: 60, param2: 100, playTime: 1000 }];
  player.channelMask[0] = true;
  player.position = 1;
  player.elapsedTime = 990;
  player.lastProcessPlayTimestamp = performance.now();
  player.resume();
  player.stop();
  assert.equal(player.processPlay(), 1);
  player.position = 0;
  player.elapsedTime = 0;
  player.lastProcessPlayTimestamp = performance.now();
  player.resume();
  assert.equal(player.processPlay(), 1);
  player.setPosition(100);
  assert.equal(player.position, 0);
  assert.equal(player.processPlay(), 1);
});

test('MIDI device discovery only selects an output when one exists', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    for (const count of [0, 1, 2]) {
      const outputs = new Map(Array.from({ length: count }, (_, i) => [`${i}`, { name: `Device ${i + 1}` }]));
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { requestMIDIAccess: async () => ({ outputs }) } });
      const player = Object.create(MIDIPlayer.prototype);
      const calls = [];
      player.webMidiIsInitialized = false;
      player.paramDefs = [{ id: 'mididevice', options: [{ items: [] }] }];
      player.setParameter = (...args) => calls.push(args);
      player.ensureWebMidiInitialized();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(player.paramDefs[0].options[0].items.length, count);
      assert.deepEqual(calls, count ? [['mididevice', 1]] : []);
    }
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});

test('sequencer advances on playerSongEnd and ejects cleanly without redundant hasPlayer', async () => {
  const { default: Sequencer } = await import('../src/Sequencer');
  const dummyPlayer = Object.assign(new Player({}, 44100), {
    canPlay: ext => ext === 'vgm',
    loadData: async () => {},
  });
  const sequencer = new Sequencer([dummyPlayer], { read: () => new Uint8Array([1]) }, () => ({}));
  const updates = [];
  sequencer.on('sequencerStateUpdate', state => updates.push(state));

  assert.equal(sequencer.isEjected(), true);

  sequencer.playContext([{ path: 'local/1.vgm' }, { path: 'local/2.vgm' }]);
  dummyPlayer.emit('playerStateUpdate', { metadata: { title: 'Song 1' } });

  assert.equal(updates.length, 2);
  assert.equal(updates[0].songLoading, true);
  assert.equal(updates[0].loadingSongPath, 'local/1.vgm');
  assert.equal(updates[1].songLoading, false);
  assert.equal(updates[1].ejected, false);
  assert.equal('hasPlayer' in updates[1], false);
  assert.equal(sequencer.getCurrSongPath(), 'local/1.vgm');

  // Calling stop() directly does NOT advance
  dummyPlayer.stop();
  assert.equal(sequencer.getCurrSongPath(), 'local/1.vgm');

  // Emitting playerSongEnd advances to next track
  dummyPlayer.emit('playerSongEnd');
  assert.equal(sequencer.getCurrSongPath(), 'local/2.vgm');

  // Ejecting cleans up sequencer state and emits ejected: true
  sequencer.eject();
  assert.equal(sequencer.isEjected(), true);
  assert.equal(sequencer.getPlayer(), null);
  assert.equal(sequencer.getCurrSongPath(), null);
  assert.equal(sequencer.getCurrContext(), null);

  const lastUpdate = updates[updates.length - 1];
  assert.equal(lastUpdate.ejected, true);
  assert.equal(lastUpdate.songPath, null);
  assert.equal('hasPlayer' in lastUpdate, false);
});

test('multi-subtune sequencing advances through subtunes and ends at the last track', () => {
  const player = new Player({}, 44100);
  player.subtune = 0;
  player.numSubtunes = 3;
  player.getNumSubtunes = () => player.numSubtunes;
  player.getSubtune = () => player.subtune;
  player.playSubtune = (idx) => {
    player.subtune = idx;
    return 0;
  };

  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);

  // Subtune 0 -> 1
  player.handleSongEnd();
  assert.equal(player.subtune, 1);
  assert.equal(songEndFired, 0);

  // Subtune 1 -> 2
  player.handleSongEnd();
  assert.equal(player.subtune, 2);
  assert.equal(songEndFired, 0);

  // Subtune 2 is the last one -> stops and emits playerSongEnd
  player.handleSongEnd();
  assert.equal(songEndFired, 1);
  assert.equal(player.stopped, true);
});

test('subtune auto-advance stops and emits playerSongEnd when playSubtune fails', () => {
  const player = new Player({}, 44100);
  player.subtune = 0;
  player.numSubtunes = 2;
  player.getNumSubtunes = () => player.numSubtunes;
  player.getSubtune = () => player.subtune;
  player.playSubtune = () => 1; // Return non-zero error code

  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);

  player.handleSongEnd();
  assert.equal(songEndFired, 1);
  assert.equal(player.stopped, true);
});

test('Host Fade smoothly attenuates audio and triggers handleSongEnd when completed', () => {
  const player = new Player({}, 44100, 256);
  player.hostFade = true;
  player.durationMs = 1000;
  player.posMs = 500;
  player.stopped = false;
  player.paused = false;
  player.getPositionMs = () => player.posMs;
  player.getDurationMs = () => player.durationMs;
  player.processAudioInner = (output) => {
    output[0].fill(1.0);
    output[1].fill(1.0);
  };

  const output = [new Float32Array(256), new Float32Array(256)];

  // Before duration: no fade
  player.processAudio(output);
  assert.equal(player.fading, false);
  assert.equal(output[0][0], 1.0);

  // At duration: Host Fade starts
  player.posMs = 1000;
  player.processAudio(output);
  assert.equal(player.fading, true);
  assert.ok(output[0][0] <= 1.0 && output[0][0] > 0.9);

  // Halfway through 5s fade (elapsed 2500ms): attenuated
  player.posMs = 3500;
  player.processAudio(output);
  assert.equal(player.fading, true);
  assert.ok(output[0][0] < 0.5 && output[0][0] > 0.05);

  // Fade completed (elapsed 5000ms): ends song and zeroes output
  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);
  player.posMs = 6000;
  player.processAudio(output);
  assert.equal(player.fading, false);
  assert.equal(songEndFired, 1);
  assert.equal(output[0][0], 0);
  assert.equal(player.stopped, true);
});

test('Host Fade respects setFadeDuration and immediately ends if duration is 0', () => {
  const player = new Player({}, 44100, 256);
  player.hostFade = true;
  player.durationMs = 1000;
  player.posMs = 1000;
  player.stopped = false;
  player.paused = false;
  player.getPositionMs = () => player.posMs;
  player.getDurationMs = () => player.durationMs;
  player.processAudioInner = (output) => {
    output[0].fill(1.0);
    output[1].fill(1.0);
  };

  player.setFadeDuration(0);
  assert.equal(player.fadeDurationMs, 0);

  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);

  const output = [new Float32Array(256), new Float32Array(256)];
  player.processAudio(output);

  assert.equal(songEndFired, 1);
  assert.equal(player.stopped, true);
  assert.equal(output[0][0], 0);
});

test('Host Fade is suppressed when looping or indefinitePlayback is enabled', () => {
  const player = new Player({}, 44100, 256);
  player.hostFade = true;
  player.durationMs = 1000;
  player.posMs = 2000; // Past duration
  player.stopped = false;
  player.paused = false;
  player.getPositionMs = () => player.posMs;
  player.getDurationMs = () => player.durationMs;
  player.processAudioInner = (output) => {
    output[0].fill(1.0);
    output[1].fill(1.0);
  };

  const output = [new Float32Array(256), new Float32Array(256)];

  // Looping mode
  player.setLooping(true);
  player.processAudio(output);
  assert.equal(player.fading, false);
  assert.equal(output[0][0], 1.0);

  // Indefinite playback parameter
  player.setLooping(false);
  player.setParameter('indefinitePlayback', true);
  player.processAudio(output);
  assert.equal(player.fading, false);
  assert.equal(output[0][0], 1.0);
});

test('toggling indefinite playback during active fadeout immediately restores full volume and continues playing', () => {
  const player = new Player({}, 44100, 256);
  player.hostFade = true;
  player.durationMs = 2000;
  player.posMs = 2500; // In fadeout range
  player.stopped = false;
  player.paused = false;
  player.getPositionMs = () => player.posMs;
  player.getDurationMs = () => player.durationMs;
  player.processAudioInner = (output) => {
    output[0].fill(1.0);
    output[1].fill(1.0);
  };

  const output = [new Float32Array(256), new Float32Array(256)];

  // Start fade
  player.processAudio(output);
  assert.equal(player.fading, true);

  // Advance time into fadeout: volume attenuated
  player.posMs = 3500; // 1000ms elapsed of 5000ms
  player.processAudio(output);
  assert.equal(player.fading, true);
  assert.ok(output[0][0] < 0.6 && output[0][0] > 0.4);

  // Toggle indefinite playback ON during fadeout
  player.setParameter('indefinitePlayback', true);
  assert.equal(player.fading, false);

  // Next render: immediately full volume (1.0), not stopped
  player.posMs = 4000;
  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);
  player.processAudio(output);
  assert.equal(player.fading, false);
  assert.equal(output[0][0], 1.0);
  assert.equal(player.stopped, false);
  assert.equal(songEndFired, 0);

  // Continue rendering indefinitely past original duration
  player.posMs = 15000;
  player.processAudio(output);
  assert.equal(output[0][0], 1.0);
  assert.equal(player.stopped, false);
  assert.equal(songEndFired, 0);

  // Toggle indefinite playback OFF: should start fade anew from current position
  player.setParameter('indefinitePlayback', false);
  assert.equal(player.fading, true);
  assert.equal(player.fadeStartMs, 15000);

  // 2500ms into new fade: volume is attenuated
  player.posMs = 17500;
  player.processAudio(output);
  assert.ok(output[0][0] < 0.3 && output[0][0] > 0.1);
  assert.equal(player.stopped, false);

  // Fade finishes
  player.posMs = 20000;
  player.processAudio(output);
  assert.equal(player.fading, false);
  assert.equal(player.stopped, true);
  assert.equal(songEndFired, 1);
});

test('trailing silence scanner triggers early cutoff and compensates gapless silence', () => {
  const sampleRate = 44100;
  const bufferSize = 256;
  const player = new Player({}, sampleRate, bufferSize);
  player.durationMs = 10000;
  player.posMs = 9600; // Inside final 5 seconds
  player.silenceDuration = 1.0;
  player.stopped = false;
  player.paused = false;
  player.getPositionMs = () => player.posMs;
  player.getDurationMs = () => player.durationMs;

  let silentFrames = 0;
  player.processAudioInner = (output) => {
    silentFrames++;
    output[0].fill(0);
    output[1].fill(0);
  };

  const output = [new Float32Array(bufferSize), new Float32Array(bufferSize)];

  // Feed silent frames until early silence cutoff threshold (0.4 * sampleRate = 17640 samples)
  const framesNeeded = Math.ceil((0.4 * sampleRate) / bufferSize);
  for (let i = 0; i < framesNeeded; i++) {
    player.processAudio(output);
    if (player.silenceSamplesRemaining > 0) break;
  }

  // Early cutoff triggered: compensated silence remaining is ~0.6 seconds (1.0 - 0.4)
  assert.ok(player.silenceSamplesRemaining > 0);
  const remainingSec = player.silenceSamplesRemaining / sampleRate;
  assert.ok(Math.abs(remainingSec - 0.6) < 0.05);
});

test('resolveRelativeUrl encodes path segments relative to arbitrary songUrl origins', async () => {
  const { resolveRelativeUrl } = await import('../src/util');
  assert.equal(
    resolveRelativeUrl(
      'https://modland.com/pub/modules/Gameboy%20Advance/Game%20%231/01.minigsf',
      'game #1.gsflib'
    ),
    'https://modland.com/pub/modules/Gameboy%20Advance/Game%20%231/game%20%231.gsflib'
  );
  assert.equal(
    resolveRelativeUrl(
      'http://localhost:8080/catalog/Sharp%20X68000%20MDX/Game/Track.mdx',
      'BANK.PDX'
    ),
    'http://localhost:8080/catalog/Sharp%20X68000%20MDX/Game/BANK.PDX'
  );
  assert.equal(resolveRelativeUrl(null, 'lib.gsflib'), null);
});

test('MDXPlayer resolves PDX companion files relative to songUrl with case fallback', async () => {
  const originalFetch = globalThis.fetch;
  const fetchedUrls = [];
  const writtenFiles = new Map();
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    if (url.endsWith('/voice.pdx')) {
      return new Response(new Uint8Array([9, 8, 7]), { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  try {
    const core = {
      FS: {
        mkdirTree() {},
        mount() {},
        filesystems: { IDBFS: {} },
        analyzePath: (filename) => ({ exists: writtenFiles.has(filename) }),
        writeFile: (filename, data) => writtenFiles.set(filename, data),
        syncfs(_populate, cb) { cb(null); },
      },
      HEAPU8: new Uint8Array(512),
      _malloc: () => 0,
      _mdx_create_context: () => 1,
      _mdx_set_rate() {},
      _mdx_set_dir() {},
      _mdx_set_speed() {},
      _mdx_get_title() {},
      _mdx_get_position_ms: () => 0,
      _mdx_get_length: () => 10,
      _mdx_get_tracks: () => 0,
      _mdx_get_track_mask: () => 0,
      _mdx_close() {},
      ccall: (name) => (name === 'mdx_get_pdx_filename' ? 'Voice.PDX' : 0),
    };

    const player = new MDXPlayer(core, 44100);
    player.audioNode = { context: { state: 'suspended' } };
    player.beginLoad();
    player.songUrl = 'https://modland.com/pub/modules/MDX/Composer/song%20%231.mdx';

    await player.loadData(new Uint8Array([1, 2, 3]), 'modland.com/MDX/Composer/song #1.mdx', {});

    assert.deepEqual(fetchedUrls, [
      'https://modland.com/pub/modules/MDX/Composer/Voice.PDX',
      'https://modland.com/pub/modules/MDX/Composer/VOICE.PDX',
      'https://modland.com/pub/modules/MDX/Composer/voice.pdx',
    ]);
    assert.ok(writtenFiles.has('/mdx/modland.com/MDX/Composer/Voice.PDX'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sequencer emits immediate songLoading state and clears it on load complete or error', async () => {
  const { default: Sequencer } = await import('../src/Sequencer');
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => requests.push({ url, signal: options.signal, resolve, reject }));

  try {
    const player = Object.assign(new Player({}, 44100), {
      canPlay: ext => ext === 'mod',
      fetchCatalogMetadata: async () => ({}),
      loadData: async () => {
        player.resume();
        player.emit('playerStateUpdate', { metadata: { title: 'Loaded Track' }, paused: false });
      },
    });

    const sequencer = new Sequencer([player], { read: () => new Uint8Array([1]) }, () => ({}));
    const updates = [];
    const errors = [];
    sequencer.on('sequencerStateUpdate', state => updates.push(state));
    sequencer.on('playerError', err => errors.push(err));

    const song = { path: 'modland.com/Protracker/4-Mat/ace.mod', href: 'https://modland.com/pub/modules/Protracker/4-Mat/ace.mod' };
    sequencer.playContext([song]);

    // Immediately emits songLoading without clearing existing metadata
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], {
      songLoading: true,
      loadingSongPath: song.path,
      paused: true,
    });

    // Resolve fetch -> player loads and emits playerStateUpdate clearing songLoading
    requests[0].resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(updates.length, 2);
    assert.equal(updates[1].songLoading, false);
    assert.equal(updates[1].loadingSongPath, null);
    assert.equal(updates[1].songPath, song.path);
    assert.equal(updates[1].metadata.title, 'Loaded Track');

    // Fetch error clears songLoading
    const badSong = { path: 'modland.com/Protracker/4-Mat/missing.mod', href: 'https://modland.com/pub/modules/Protracker/4-Mat/missing.mod' };
    sequencer.playContext([badSong]);
    assert.equal(updates[updates.length - 1].songLoading, true);

    requests[1].reject(new Error('HTTP 404'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(errors.length, 1);
    assert.equal(updates[updates.length - 1].songLoading, false);
    assert.equal(updates[updates.length - 1].loadingSongPath, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function createMockMidiCore() {
  return {
    FS: {
      mkdir() {},
      mount() {},
      filesystems: { IDBFS: {} },
      analyzePath: () => ({ exists: false }),
    },
    _malloc: () => 0,
    _tp_init() {},
    _tp_note_on() {},
    _tp_note_off() {},
    _tp_pitch_bend() {},
    _tp_control_change() {},
    _tp_program_change() {},
    _tp_panic() {},
    _tp_panic_channel() {},
    _tp_render() {},
    _tp_reset() {},
    _tp_set_synth_engine() {},
    _tp_set_reverb() {},
    _tp_get_fluid_synth: () => 1,
    _fluid_synth_set_chorus_on() {},
    _fluid_synth_set_chorus() {},
    _tp_set_polyphony() {},
    _tp_get_polyphony: () => 128,
    _tp_set_bank() {},
    _adl_getBanksCount: () => 0,
    _adl_getBankNames: () => 0,
    UTF8ToString: () => '',
    getValue: () => 0,
  };
}

test('Web MIDI playback is not cut off early by trailing silence detection and honors full Insert Silence duration', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const sampleRate = 44100;
  const bufferSize = 256;
  const player = new MIDIPlayer(createMockMidiCore(), sampleRate, bufferSize);
  player.setParameter('synthengine', 2); // MIDI_ENGINE_WEBMIDI
  player.setSilenceDuration(1.0);

  player.midiFilePlayer.events = [
    { subtype: 9, channel: 0, param1: 60, param2: 100, playTime: 0 },
    { subtype: 8, channel: 0, param1: 60, param2: 0, playTime: 10000 },
  ];
  player.midiFilePlayer.channelMask[0] = true;
  player.midiFilePlayer.position = 1;
  player.midiFilePlayer.elapsedTime = 6000; // Inside final 5 seconds
  player.durationMs = 10000;
  player.midiFilePlayer.resume();
  player.resume();

  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);

  const output = [new Float32Array(bufferSize), new Float32Array(bufferSize)];
  const framesPastThreshold = Math.ceil((0.4 * sampleRate) / bufferSize) + 10;

  // Web MIDI writes no PCM to output, so output stays all zeros; playback must NOT end early.
  for (let i = 0; i < framesPastThreshold; i++) {
    player.midiFilePlayer.lastProcessPlayTimestamp = performance.now();
    output[0].fill(0);
    output[1].fill(0);
    player.processAudio(output);
  }

  assert.equal(songEndFired, 0);
  assert.equal(player.stopped, false);
  assert.equal(player.trailingSilenceSamples, 0);
  assert.equal(player.silenceSamplesRemaining, 0);

  // When Web MIDI genuinely finishes, Insert Silence waits the full configured duration.
  player.midiFilePlayer.position = player.midiFilePlayer.events.length;
  player.midiFilePlayer.elapsedTime = 10200;
  player.midiFilePlayer.lastSendTimestamp = performance.now() - 200;
  player.midiFilePlayer.lastProcessPlayTimestamp = performance.now();
  player.processAudio(output);

  assert.equal(songEndFired, 0);
  assert.equal(player.silenceSamplesRemaining, Math.round(1.0 * sampleRate));

  const silenceFrames = Math.ceil(sampleRate / bufferSize);
  for (let i = 0; i < silenceFrames; i++) {
    player.processAudio(output);
  }
  assert.equal(songEndFired, 1);
  assert.equal(player.stopped, true);
});

test('softsynth MIDI trims trailing silence when playing, ignores it when paused, and respects transient synth engine', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const sampleRate = 44100;
  const bufferSize = 256;
  const player = new MIDIPlayer(createMockMidiCore(), sampleRate, bufferSize);
  player.setParameter('synthengine', 0); // SoundFont (libFluidLite)

  player.midiFilePlayer.events = [
    { subtype: 9, channel: 0, param1: 60, param2: 100, playTime: 0 },
    { subtype: 8, channel: 0, param1: 60, param2: 0, playTime: 10000 },
  ];
  player.midiFilePlayer.channelMask[0] = true;
  player.midiFilePlayer.position = 1;
  player.midiFilePlayer.elapsedTime = 6000;
  player.durationMs = 10000;
  player.midiFilePlayer.resume();
  player.resume();

  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);

  const output = [new Float32Array(bufferSize), new Float32Array(bufferSize)];
  const framesNeeded = Math.ceil((0.4 * sampleRate) / bufferSize);

  // Pausing must sync Player.paused and prevent trailing-silence cutoff.
  assert.equal(player.togglePause(), true);
  assert.equal(player.paused, true);
  assert.equal(player.midiFilePlayer.paused, true);
  for (let i = 0; i < framesNeeded + 5; i++) {
    output[0].fill(0);
    output[1].fill(0);
    player.processAudio(output);
  }
  assert.equal(songEndFired, 0);
  assert.equal(player.stopped, false);

  // Unpause, accumulate partial silence, and verify seekMs resets silence counters.
  assert.equal(player.togglePause(), false);
  for (let i = 0; i < Math.floor(framesNeeded / 2); i++) {
    output[0].fill(0);
    output[1].fill(0);
    player.processAudio(output);
  }
  assert.ok(player.trailingSilenceSamples > 0);
  player.seekMs(5500);
  assert.equal(player.trailingSilenceSamples, 0);
  assert.equal(player.silenceSamplesRemaining, 0);

  // Switching persisted synthengine to Web MIDI then overriding transiently to OPL3
  // must reset silence samples and use the transient softsynth engine.
  player.midiFilePlayer.elapsedTime = 6000;
  player.processAudio(output);
  assert.ok(player.trailingSilenceSamples > 0);

  player.setParameter('synthengine', 2); // Persisted Web MIDI
  assert.equal(player.trailingSilenceSamples, 0);
  assert.equal(player.midiFilePlayer.useWebMIDI, true);

  player.setTransientParameter('synthengine', 1); // Transient OPL3 (autoengine)
  assert.equal(player.params.synthengine, 2);
  assert.equal(player.midiFilePlayer.useWebMIDI, false);
  player.midiFilePlayer.elapsedTime = 6000;
  player.midiFilePlayer.position = 1;
  player.midiFilePlayer.resume();

  for (let i = 0; i < framesNeeded; i++) {
    output[0].fill(0);
    output[1].fill(0);
    player.processAudio(output);
    if (player.stopped) break;
  }
  assert.equal(songEndFired, 1);
  assert.equal(player.stopped, true);
});

test('Player.processAudio exits cleanly when processAudioInner enters transition silence', () => {
  const sampleRate = 44100;
  const bufferSize = 256;
  const player = new Player({}, sampleRate, bufferSize);
  player.hostFade = true;
  player.setFadeDuration(0);
  player.durationMs = 1000;
  player.posMs = 1000;
  player.setSilenceDuration(1.0);
  player.stopped = false;
  player.paused = false;
  player.getPositionMs = () => player.posMs;
  player.getDurationMs = () => player.durationMs;
  player.processAudioInner = (output) => {
    output[0].fill(0.5);
    output[1].fill(0.5);
    player.handleSongEnd();
  };

  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);

  const output = [new Float32Array(bufferSize), new Float32Array(bufferSize)];
  player.processAudio(output);

  assert.equal(songEndFired, 0);
  assert.equal(player.stopped, false);
  assert.equal(player.fading, false);
  assert.equal(player.silenceSamplesRemaining, Math.round(1.0 * sampleRate));
  assert.equal(output[0][0], 0);
  assert.equal(output[1][0], 0);
});

test('VGMPlayer deinterleaves 4096-frame stereo buffers, refreshes Int32Array view on heap growth, and handles song end', () => {
  const sampleRate = 48000;
  const bufferSize = 4096;
  const ptr = 64;
  let heapBuffer = new ArrayBuffer(ptr + bufferSize * 8 + 64);
  let renderReturn = bufferSize * 8;

  const core = {
    HEAPU8: new Uint8Array(heapBuffer),
    _malloc: () => ptr,
    _lvgm_init: () => 1,
    _lvgm_set_yrw801_rom_path: () => {},
    _lvgm_stop: () => {},
    stringToNewUTF8: () => 0,
    _lvgm_render: (_ctx, bufPtr, count) => {
      assert.equal(bufPtr, ptr);
      assert.equal(count, bufferSize);
      if (renderReturn === 0) return 0;
      const view = new Int32Array(core.HEAPU8.buffer, bufPtr, count * 2);
      for (let i = 0; i < count; i++) {
        view[i * 2] = 0x4000000;      // +0.5 after / 0x8000000
        view[i * 2 + 1] = -0x2000000; // -0.25 after / 0x8000000
      }
      return renderReturn;
    },
  };

  const player = new VGMPlayer(core, sampleRate, bufferSize);
  player.resume();

  const output = [new Float32Array(bufferSize), new Float32Array(bufferSize)];
  player.processAudioInner(output);

  assert.equal(output[0][0], 0.5);
  assert.equal(output[1][0], -0.25);
  assert.equal(output[0][2048], 0.5);
  assert.equal(output[1][2048], -0.25);
  assert.equal(output[0][4095], 0.5);
  assert.equal(output[1][4095], -0.25);

  // Simulate Emscripten ALLOW_MEMORY_GROWTH replacing the underlying ArrayBuffer.
  heapBuffer = new ArrayBuffer(ptr + bufferSize * 8 + 4096);
  core.HEAPU8 = new Uint8Array(heapBuffer);
  output[0].fill(0);
  output[1].fill(0);
  player.processAudioInner(output);

  assert.equal(output[0][4095], 0.5);
  assert.equal(output[1][4095], -0.25);

  // End-of-song signaling when _lvgm_render returns 0.
  let songEndFired = 0;
  player.on('playerSongEnd', () => songEndFired++);
  renderReturn = 0;
  player.processAudioInner(output);

  assert.equal(songEndFired, 1);
  assert.equal(player.stopped, true);
});

test('MDXPlayer avoids double-closing on song end and advances cleanly in Sequencer', async () => {
  const { default: Sequencer } = await import('../src/Sequencer');
  const writtenFiles = new Map();
  let closeCalls = 0;
  let openCalls = 0;
  let calcResult = 0;
  const freedPtrs = [];
  let nextPtr = 64;

  const core = {
    FS: {
      mkdirTree() {},
      mount() {},
      filesystems: { IDBFS: {} },
      analyzePath: (filename) => ({ exists: writtenFiles.has(filename) }),
      writeFile: (filename, data) => writtenFiles.set(filename, data),
      syncfs(_populate, cb) { cb(null); },
    },
    HEAPU8: new Uint8Array(2048),
    _malloc: (size) => { const ptr = nextPtr; nextPtr += size; return ptr; },
    _free: (ptr) => freedPtrs.push(ptr),
    _mdx_create_context: () => 1,
    _mdx_set_rate() {},
    _mdx_set_speed() {},
    _mdx_set_max_loop() {},
    _mdx_get_title() {},
    _mdx_get_position_ms: () => 199518,
    _mdx_get_length: () => 199,
    _mdx_get_length_ms: () => 199518,
    _mdx_get_tracks: () => 0,
    _mdx_get_track_mask: () => 0,
    _mdx_calc_sample: () => calcResult,
    _mdx_close: () => {
      closeCalls++;
      if (closeCalls > openCalls) {
        throw new Error('double close');
      }
    },
    ccall: (name) => {
      if (name === 'mdx_get_pdx_filename') return null;
      if (name === 'mdx_open') { openCalls++; return 0; }
      return 0;
    },
  };

  const player = new MDXPlayer(core, 44100, 256);
  player.audioNode = { context: { state: 'suspended' } };

  const sequencer = new Sequencer(
    [player],
    { read: () => new Uint8Array([1, 2, 3]) },
    () => ({}),
  );

  // Stopping before any song is opened should not invoke _mdx_close.
  player.stop();
  assert.equal(closeCalls, 0);

  sequencer.playContext([{ path: 'local/first.mdx' }, { path: 'local/second.mdx' }]);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(openCalls, 1);
  assert.equal(closeCalls, 0);
  assert.equal(freedPtrs.length, 1);
  assert.equal(player.getDurationMs(), 199518);

  // Trigger natural song end -> Player.advanceOrEnd() stops player & emits playerSongEnd,
  // Sequencer.nextSong() calls playSong() -> player.stop() again. Must close only once.
  const output = [new Float32Array(256).fill(1), new Float32Array(256).fill(1)];
  calcResult = 0;
  player.processAudio(output);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(output[0][0], 0);
  assert.equal(output[1][0], 0);
  assert.equal(closeCalls, 1);
  assert.equal(openCalls, 2);
  assert.equal(sequencer.getCurrSongPath(), 'local/second.mdx');

  // Calling stop() repeatedly after ejection must remain a no-op.
  sequencer.eject();
  player.stop();
  assert.equal(closeCalls, 2);
});

test('MDXPlayer exposes and applies indefinitePlayback via _mdx_set_max_loop', async () => {
  const maxLoopCalls = [];
  const core = {
    FS: {
      mkdirTree() {},
      mount() {},
      filesystems: { IDBFS: {} },
      analyzePath: () => ({ exists: true }),
    },
    HEAPU8: new Uint8Array(2048),
    _malloc: () => 0,
    _free() {},
    _mdx_create_context: () => 42,
    _mdx_set_rate() {},
    _mdx_set_speed() {},
    _mdx_set_max_loop: (ctx, loops) => maxLoopCalls.push([ctx, loops]),
    _mdx_get_title() {},
    _mdx_get_position_ms: () => 0,
    _mdx_get_length_ms: () => 120000,
    _mdx_get_tracks: () => 0,
    _mdx_get_track_mask: () => 0,
    _mdx_close() {},
    ccall: (name) => (name === 'mdx_get_pdx_filename' ? null : 0),
  };

  const player = new MDXPlayer(core, 44100, 256);
  player.audioNode = { context: { state: 'suspended' } };

  await player.loadData(new Uint8Array([1, 2, 3]), 'track.mdx', { 'mdx.indefinitePlayback': true });
  assert.equal(player.getParameter('indefinitePlayback'), true);
  assert.deepEqual(maxLoopCalls, [[42, 0]]);

  player.setParameter('indefinitePlayback', false);
  assert.equal(player.getParameter('indefinitePlayback'), false);
  assert.deepEqual(maxLoopCalls, [[42, 0], [42, 3]]);
});

test('Spectrogram cancels pending rAF on pause so rapid same-frame song switches never spawn duplicate loops', async () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origRAF = globalThis.requestAnimationFrame;
  const origCancelRAF = globalThis.cancelAnimationFrame;

  const scheduled = new Map();
  const cancelled = [];
  let nextId = 1;

  const stubCtx = {
    fillStyle: '',
    fillRect() {},
    translate() {},
    drawImage() {},
    setTransform() {},
  };
  const makeCanvas = () => ({ width: 8, height: 8, getContext: () => stubCtx });

  globalThis.window = { location: { search: '' } };
  globalThis.document = { createElement: () => makeCanvas() };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    cancelled.push(id);
    scheduled.delete(id);
  };

  try {
    const { default: Spectrogram } = await import('../src/Spectrogram');
    const heap = new Float32Array(64);
    const core = {
      _cqt_init: () => 16,
      _cqt_bin_to_freq: () => 440,
      _malloc: () => 0,
      _cqt_calc() {},
      _cqt_render_line() {},
      HEAPF32: heap,
    };
    const audioCtx = {
      sampleRate: 44100,
      createAnalyser: () => ({
        frequencyBinCount: 16,
        getByteFrequencyData() {},
        getFloatTimeDomainData() {},
      }),
    };
    const sourceNode = { connect() {} };

    const spec = new Spectrogram(core, audioCtx, sourceNode, makeCanvas(), makeCanvas(), null);
    spec.setSpeed(2);
    assert.equal(scheduled.size, 0);

    let frameDraws = 0;
    const origUpdate = spec.updateFrame;
    spec.updateFrame = () => {
      frameDraws++;
      origUpdate();
    };

    const flushFrame = () => {
      const callbacks = [...scheduled.entries()];
      scheduled.clear();
      for (const [, cb] of callbacks) cb();
    };

    // Start playing
    spec.setPaused(false);
    spec.setPaused(false);
    assert.equal(scheduled.size, 1);

    // Run one frame -> schedules next rAF
    flushFrame();
    assert.equal(frameDraws, 1);
    assert.equal(scheduled.size, 1);

    // Simulate 3 fast same-frame song switches (paused: true -> paused: false before next vsync)
    for (let i = 0; i < 3; i++) {
      spec.setPaused(true);
      spec.setPaused(false);
    }
    assert.equal(cancelled.length, 3);
    assert.equal(scheduled.size, 1);

    // Next vsync must draw exactly once, not 4x
    flushFrame();
    assert.equal(frameDraws, 2);
    assert.equal(scheduled.size, 1);

    // Pausing cancels pending rAF cleanly
    spec.setPaused(true);
    assert.equal(scheduled.size, 0);
    flushFrame();
    assert.equal(frameDraws, 2);
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCancelRAF;
  }
});

function encodeMidiVlq(value) {
  const bytes = [value & 0x7f];
  let v = value >> 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

function buildFormat1Midi(tracks, ticksPerBeat = 480) {
  const bytes = [
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x01,
    (tracks.length >> 8) & 0xff, tracks.length & 0xff,
    (ticksPerBeat >> 8) & 0xff, ticksPerBeat & 0xff,
  ];
  for (const track of tracks) {
    const body = [];
    for (const [delta, ...msg] of track) {
      body.push(...encodeMidiVlq(delta), ...msg);
    }
    body.push(0x00, 0xff, 0x2f, 0x00);
    bytes.push(
      0x4d, 0x54, 0x72, 0x6b,
      (body.length >> 24) & 0xff,
      (body.length >> 16) & 0xff,
      (body.length >> 8) & 0xff,
      body.length & 0xff,
      ...body,
    );
  }
  return new Uint8Array(bytes);
}

test('getLoopedEvents requires CC 102, respects loop boundaries, and emits valid channel cleanup', async () => {
  const { default: MIDIFile } = await import('../src/players/midi/midi-helpers');
  const { default: MIDIEvents } = await import('../src/players/midi/MIDIEvents');

  // 1. Track with CC 103 but NO CC 102 (e.g. N64 jingle) must not loop.
  const jingleBuf = buildFormat1Midi([
    [
      [0, 0x90, 60, 100],   // ch 0 note on at 0ms
      [480, 0x80, 60, 0],   // ch 0 note off at 500ms
      [480, 0xb0, 103, 0],  // CC 103 at 1000ms (no CC 102)
    ],
    [
      [0, 0x91, 64, 100],   // ch 1 note on at 0ms
      [480, 0x81, 64, 0],   // ch 1 note off at 500ms
      [480, 0xb1, 103, 0],  // CC 103 at 1000ms (no CC 102)
    ],
  ]);
  const jingleMidi = new MIDIFile(jingleBuf);
  const jingleTracks = jingleMidi.tracks.map((_, i) => jingleMidi.getTrackEvents(i));
  const jingleEvents = jingleMidi.getLoopedEvents(jingleTracks, 1);
  const jingleNoteOns = jingleEvents.filter(e => e.subtype === MIDIEvents.EVENT_MIDI_NOTE_ON && e.param2 > 0);
  assert.equal(jingleNoteOns.length, 2);
  assert.equal(Math.round(jingleEvents[jingleEvents.length - 1].playTime), 1000);

  // 2. Asymmetric tracks: short rhythm track loops 0..500ms while main track runs 0..2000ms
  //    including a late note at 1875ms right before CC 103 at 2000ms.
  const asymBuf = buildFormat1Midi([
    [
      [0, 0xb0, 102, 0],    // CC 102 at 0ms
      [0, 0x90, 60, 100],   // main note 1 at 0ms
      [480, 0x80, 60, 0],   // off at 500ms
      [1320, 0x90, 62, 100],// late note at 1875ms (tick 1800)
      [60, 0x80, 62, 0],    // off at 1937.5ms (tick 1860)
      [60, 0xb0, 103, 0],   // CC 103 at 2000ms (tick 1920)
    ],
    [
      [0, 0xb1, 102, 0],    // CC 102 at 0ms
      [0, 0x91, 36, 100],   // short kick at 0ms
      [240, 0x81, 36, 0],   // off at 250ms
      [240, 0xb1, 103, 0],  // CC 103 at 500ms (repeats 4x across 2000ms)
    ],
  ]);
  const asymMidi = new MIDIFile(asymBuf);
  const asymTracks = asymMidi.tracks.map((_, i) => asymMidi.getTrackEvents(i));
  const asymEvents = asymMidi.getLoopedEvents(asymTracks, 1);

  const mainNoteOns = asymEvents.filter(e => e.channel === 0 && e.subtype === MIDIEvents.EVENT_MIDI_NOTE_ON && e.param2 > 0);
  const shortNoteOns = asymEvents.filter(e => e.channel === 1 && e.subtype === MIDIEvents.EVENT_MIDI_NOTE_ON && e.param2 > 0);
  // Main track plays once (including the late note at 1875ms); short track unrolls 4x across 0..2000ms.
  assert.equal(mainNoteOns.length, 2);
  assert.equal(Math.round(mainNoteOns[1].playTime), 1875);
  assert.equal(shortNoteOns.length, 4);
  assert.equal(Math.round(asymEvents[asymEvents.length - 1].playTime), 2000);

  // Cleanup events must have valid numeric channels and include both CC 123 and CC 64.
  const allNotesOffEvs = asymEvents.filter(e => e.subtype === MIDIEvents.EVENT_MIDI_CONTROLLER && e.param1 === 123);
  const sustainOffEvs = asymEvents.filter(e => e.subtype === MIDIEvents.EVENT_MIDI_CONTROLLER && e.param1 === 64);
  assert.deepEqual(allNotesOffEvs.map(e => e.channel).sort(), [0, 1]);
  assert.deepEqual(sustainOffEvs.map(e => e.channel).sort(), [0, 1]);
});

test('MIDIFile.getEvents unrolls CC 102/103 tracks once for piano roll parity without extra work on standard MIDIs', async () => {
  const { default: MIDIFile } = await import('../src/players/midi/midi-helpers');
  const { default: MIDIEvents } = await import('../src/players/midi/MIDIEvents');
  const { parseMidiData } = await import('../src/piano-roll/midi-parser');

  // 1. Standard MIDI (and CC 103-only jingle) must never invoke getLoopedEvents or getTrackEvents.
  const standardBuf = buildFormat1Midi([
    [
      [0, 0x90, 60, 100],
      [480, 0x80, 60, 0],
      [480, 0xb0, 103, 0],
    ],
    [
      [0, 0x91, 64, 100],
      [480, 0x81, 64, 0],
    ],
  ]);
  const standardMidi = new MIDIFile(standardBuf);
  let loopedCalls = 0;
  let trackEventCalls = 0;
  standardMidi.getLoopedEvents = () => { loopedCalls++; return []; };
  standardMidi.getTrackEvents = () => { trackEventCalls++; return []; };

  const stdEvents = standardMidi.getEvents();
  assert.equal(loopedCalls, 0);
  assert.equal(trackEventCalls, 0);
  assert.equal(stdEvents.filter(e => e.subtype === MIDIEvents.EVENT_MIDI_NOTE_ON && e.param2 > 0).length, 2);
  // End-of-track cleanup (CC 123 + CC 64) still injected.
  assert.equal(stdEvents.filter(e => e.subtype === MIDIEvents.EVENT_MIDI_CONTROLLER && e.param1 === 123).length, 2);
  assert.equal(stdEvents.filter(e => e.subtype === MIDIEvents.EVENT_MIDI_CONTROLLER && e.param1 === 64).length, 2);

  // 2. Asymmetric CC 102/103 MIDI: getEvents() and parseMidiData() match in duration and note count.
  const asymBuf = buildFormat1Midi([
    [
      [0, 0xb0, 102, 0],
      [0, 0x90, 60, 100],
      [480, 0x80, 60, 0],
      [1440, 0xb0, 103, 0], // 2000ms
    ],
    [
      [0, 0xb1, 102, 0],
      [0, 0x91, 36, 100],
      [240, 0x81, 36, 0],
      [240, 0xb1, 103, 0],  // 500ms -> unrolls 4x
    ],
  ]);
  const asymEvents = new MIDIFile(asymBuf).getEvents();
  const parsed = parseMidiData(asymBuf);

  assert.equal(Math.round(asymEvents[asymEvents.length - 1].playTime), 2000);
  assert.equal(Math.round(parsed.durationMs), 2000);
  assert.equal(parsed.notes.filter(n => n.channel === 0).length, 1);
  assert.equal(parsed.notes.filter(n => n.channel === 1).length, 4);
});

test('MIDIPlayer plays SoundFont MIDI jingles once and matches piano roll duration on asymmetric loops', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const { parseMidiData } = await import('../src/piano-roll/midi-parser');

  const baseCore = createMockMidiCore();
  const core = {
    ...baseCore,
    FS: {
      ...baseCore.FS,
      analyzePath: (p) => ({ exists: p.endsWith('.sf2') }),
    },
    _tp_set_ch10_melodic() {},
  };
  const player = new MIDIPlayer(core, 44100, 256);
  player._loadSoundfont = () => {};
  player.fetchCatalogMetadata = async () => ({});

  // 1. N64 jingle with CC 103 only plays once (no 2x unrolling).
  const jingleBuf = buildFormat1Midi([
    [
      [0, 0x90, 60, 100],
      [480, 0x80, 60, 0],
      [480, 0xb0, 103, 0],
    ],
    [
      [0, 0x91, 64, 100],
      [480, 0x81, 64, 0],
      [480, 0xb1, 103, 0],
    ],
  ]);
  await player.loadData(jingleBuf, 'Nintendo 64 (SoundFont MIDI)/Mario Kart 64/21 - Starting Race (Versus).mid', {});
  const parsedJingle = parseMidiData(jingleBuf);
  assert.equal(Math.round(player.getDurationMs()), 1000);
  assert.equal(Math.round(player.getDurationMs()), Math.round(parsedJingle.durationMs));

  // 2. N64 asymmetric track plays main song once while unrolling short rhythm track, matching piano roll.
  const asymBuf = buildFormat1Midi([
    [
      [0, 0xb0, 102, 0],
      [0, 0x90, 60, 100],
      [480, 0x80, 60, 0],
      [1440, 0xb0, 103, 0],
    ],
    [
      [0, 0xb1, 102, 0],
      [0, 0x91, 36, 100],
      [240, 0x81, 36, 0],
      [240, 0xb1, 103, 0],
    ],
  ]);
  await player.loadData(asymBuf, 'Nintendo 64 (SoundFont MIDI)/Bomberman 64/09 - Black City.mid', {});
  const parsedAsym = parseMidiData(asymBuf);
  assert.equal(Math.round(player.getDurationMs()), 2000);
  assert.equal(Math.round(player.getDurationMs()), Math.round(parsedAsym.durationMs));
  assert.equal(parsedAsym.notes.filter(n => n.channel === 1).length, 4);
});

test('estimateMidiInitialGain preserves unity gain for normal MIDIs and attenuates unison/max-vel MIDIs', async () => {
  const { default: MIDIFile } = await import('../src/players/midi/midi-helpers');
  const { estimateMidiInitialGain } = await import('../src/players/midi/midi-headroom');

  // 1. Normal moderate MIDI (3-note triad at vel 90, default CC7=100) -> unity gain 1.0
  const normalBuf = buildFormat1Midi([
    [
      [0, 0x90, 60, 90],
      [0, 0x90, 64, 90],
      [0, 0x90, 67, 90],
      [480, 0x80, 60, 0],
      [0, 0x80, 64, 0],
      [0, 0x80, 67, 0],
    ],
  ]);
  const normalRes = estimateMidiInitialGain(new MIDIFile(normalBuf).getEvents());
  assert.equal(normalRes.gain, 1.0);
  assert.equal(normalRes.maxVoices, 3);

  // 2. Hot unison-stacked MIDI (6 channels playing same pitch at vel 127, CC7=127) -> attenuated < 1.0
  const hotTracks = [];
  for (let ch = 0; ch < 6; ch++) {
    hotTracks.push([
      [0, 0xb0 + ch, 7, 127],
      [0, 0x90 + ch, 60, 127],
      [0, 0x90 + ch, 67, 127],
      [480, 0x80 + ch, 60, 0],
      [0, 0x80 + ch, 67, 0],
    ]);
  }
  const hotRes = estimateMidiInitialGain(new MIDIFile(buildFormat1Midi(hotTracks)).getEvents());
  assert.ok(hotRes.gain < 0.5, `expected hot MIDI gain < 0.5, got ${hotRes.gain}`);
  assert.ok(hotRes.gain >= 0.2, `expected hot MIDI gain >= 0.2 floor, got ${hotRes.gain}`);
  assert.equal(hotRes.maxVoices, 12);
});

test('MIDIPlayer FluidLite peak guard attenuates unclamped float32 peaks with zero overshoot, latches downward, logs, and resets cleanly', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');

  const bufferSize = 128;
  const heapF32 = new Float32Array(bufferSize * 2);
  let nextBlockBuilder = () => heapF32.fill(0);

  const mockCore = {
    ...createMockMidiCore(),
    HEAPF32: heapF32,
    _malloc: () => 0,
    _tp_render: () => {
      nextBlockBuilder();
    },
    ccall: () => 0,
  };

  const player = new MIDIPlayer(mockCore, 44100, bufferSize);
  player.audioNode = { context: { state: 'suspended' } };
  player.midiFilePlayer.processPlaySynth = () => {
    nextBlockBuilder();
    return bufferSize * 2;
  };
  player.setParameter('synthengine', 0); // MIDI_ENGINE_LIBFLUIDLITE

  const outL = new Float32Array(bufferSize);
  const outR = new Float32Array(bufferSize);
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));

  try {
    // 1. Quiet block (0.5) passes through untouched at unity gain (1.0)
    nextBlockBuilder = () => {
      for (let i = 0; i < bufferSize; i++) {
        heapF32[i * 2] = 0.5;
        heapF32[i * 2 + 1] = -0.5;
      }
    };
    player.processAudioInner([outL, outR]);
    assert.equal(player.fluidAutoGain, 1.0);
    assert.ok(Math.abs(outL[0] - 0.5) < 1e-6);
    assert.ok(Math.abs(outR[0] + 0.5) < 1e-6);
    assert.equal(logs.length, 0);

    // 1b. Negligible overshoot (peak 0.73 -> 0.708 / 0.73 = 0.97 > 0.95) is ignored
    nextBlockBuilder = () => {
      for (let i = 0; i < bufferSize; i++) {
        heapF32[i * 2] = 0.73;
        heapF32[i * 2 + 1] = -0.73;
      }
    };
    player.processAudioInner([outL, outR]);
    assert.equal(player.fluidAutoGain, 1.0);
    assert.ok(Math.abs(outL[0] - 0.73) < 1e-6);
    assert.equal(logs.length, 0);

    // 2. Hot block peaking at 2.5 starting at frame 80 triggers peak guard with zero overshoot (> 0.708 / -3 dBFS)
    nextBlockBuilder = () => {
      for (let i = 0; i < bufferSize; i++) {
        const val = i < 80 ? 0.4 : 2.5;
        heapF32[i * 2] = val;
        heapF32[i * 2 + 1] = -val;
      }
    };
    player.processAudioInner([outL, outR]);
    const expectedGain = 0.708 / 2.5;
    assert.ok(Math.abs(player.fluidAutoGain - expectedGain) < 1e-6);
    for (let i = 0; i < bufferSize; i++) {
      assert.ok(Math.abs(outL[i]) <= 0.7081, `overshoot L at ${i}: ${outL[i]}`);
      assert.ok(Math.abs(outR[i]) <= 0.7081, `overshoot R at ${i}: ${outR[i]}`);
    }
    // Ramp starts at frame 16 (80 - 64) so frame 0 still uses prevGain (1.0) and frame 80 uses expectedGain
    assert.ok(Math.abs(outL[0] - 0.4) < 1e-6);
    assert.ok(Math.abs(outL[80] - 0.708) < 1e-5);
    assert.ok(logs.some(msg => msg.includes('peak guard attenuated FluidLite')), 'expected console log on peak guard trigger');

    // 3. Subsequent quiet block stays latched at expectedGain (no AGC pumping back up)
    nextBlockBuilder = () => {
      for (let i = 0; i < bufferSize; i++) {
        heapF32[i * 2] = 0.5;
        heapF32[i * 2 + 1] = 0.5;
      }
    };
    player.processAudioInner([outL, outR]);
    assert.ok(Math.abs(player.fluidAutoGain - expectedGain) < 1e-6);
    assert.ok(Math.abs(outL[0] - 0.5 * expectedGain) < 1e-5);

    // 4. Switching SoundFont resets fluidAutoGain back to predictedFluidGain
    player.predictedFluidGain = 0.75;
    player._loadSoundfont('/soundfonts/generaluser.sf2');
    assert.equal(player.fluidAutoGain, 0.75);

    // 5. OPL3 (synthengine = 1) bypasses FluidLite peak guard
    player.setParameter('synthengine', 1);
    nextBlockBuilder = () => {
      for (let i = 0; i < bufferSize; i++) {
        heapF32[i * 2] = 1.5;
        heapF32[i * 2 + 1] = -1.5;
      }
    };
    player.processAudioInner([outL, outR]);
    assert.ok(Math.abs(outL[0] - 1.5) < 1e-6);

    // 6. stop() resets predictedFluidGain and fluidAutoGain back to 1.0
    player.stop();
    assert.equal(player.predictedFluidGain, 1.0);
    assert.equal(player.fluidAutoGain, 1.0);
  } finally {
    console.log = origLog;
  }
});

test('MIDIPlayer loads custom SoundFonts once across consecutive tracks without bouncing to default', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const existingFiles = new Set(['/soundfonts/gmgsx-plus.sf2']);
  const loadedSoundfonts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });

  try {
    const baseCore = createMockMidiCore();
    const core = {
      ...baseCore,
      FS: {
        ...baseCore.FS,
        mkdirTree() {},
        readdir: () => [...existingFiles]
          .filter(p => p.startsWith('/soundfonts/user/'))
          .map(p => p.slice('/soundfonts/user/'.length)),
        analyzePath: (p) => ({ exists: p === '/soundfonts/user/' || existingFiles.has(p) }),
        writeFile: (p) => existingFiles.add(p),
        syncfs(_populate, cb) { cb(null); },
      },
      _tp_set_ch10_melodic() {},
      ccall: (name, _ret, _types, args) => {
        if (name === 'tp_load_soundfont') loadedSoundfonts.push(args[0]);
        return 1;
      },
    };

    const player = new MIDIPlayer(core, 44100, 256);
    player.audioNode = { context: { state: 'suspended' } };
    const defaultSf2 = player.getParamDefault('soundfont');
    existingFiles.add(`/soundfonts/${defaultSf2}`);
    player.handleFileSystemReady();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(loadedSoundfonts, [`/soundfonts/${defaultSf2}`]);
    loadedSoundfonts.length = 0;

    const midiBuf = buildFormat1Midi([[[0, 0x90, 60, 100], [480, 0x80, 60, 0]]]);
    const flush = () => new Promise(resolve => setImmediate(resolve));

    // Track 1 in Nokia 3510 folder: loads custom bank once
    player.fetchCatalogMetadata = async () => ({ soundfont: 'http://localhost:8080/catalog/Mobile%20Ringtones/Nokia/3510/3510.sf2' });
    await player.loadData(midiBuf, 'Mobile Ringtones/Nokia/3510/Track1.mid', {});
    await flush();
    assert.deepEqual(loadedSoundfonts, ['/soundfonts/user/3510.sf2']);
    assert.equal(player.getParameter('soundfont'), 'user/3510.sf2');

    // Track 2 & 3 in same folder: zero additional SoundFont loads (no bounce to default)
    await player.loadData(midiBuf, 'Mobile Ringtones/Nokia/3510/Track2.mid', {});
    await flush();
    await player.loadData(midiBuf, 'Mobile Ringtones/Nokia/3510/Track3.mid', {});
    await flush();
    assert.deepEqual(loadedSoundfonts, ['/soundfonts/user/3510.sf2']);

    // Track 4 in different custom-SF2 folder: transitions directly from 3510.sf2 -> 6230.sf2
    player.fetchCatalogMetadata = async () => ({ soundfont: 'http://localhost:8080/catalog/Mobile%20Ringtones/Nokia/6230/6230.sf2' });
    await player.loadData(midiBuf, 'Mobile Ringtones/Nokia/6230/Track4.mid', {});
    await flush();
    assert.deepEqual(loadedSoundfonts, ['/soundfonts/user/3510.sf2', '/soundfonts/user/6230.sf2']);

    // Track 5 in regular MIDI folder: restores default SoundFont once
    player.fetchCatalogMetadata = async () => ({});
    await player.loadData(midiBuf, 'MIDI/Standard/Track5.mid', {});
    await flush();
    assert.deepEqual(loadedSoundfonts, [
      '/soundfonts/user/3510.sf2',
      '/soundfonts/user/6230.sf2',
      `/soundfonts/${defaultSf2}`,
    ]);
    assert.equal(player.getParameter('soundfont'), defaultSf2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MIDIPlayer ignores stale async SoundFont downloads and preserves active SoundFont on late FS ready', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const existingFiles = new Set(['/soundfonts/fast.sf2']);
  const loadedSoundfonts = [];
  const pendingFetches = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url) => new Promise(resolve => pendingFetches.push({ url, resolve }));

  try {
    const baseCore = createMockMidiCore();
    const core = {
      ...baseCore,
      FS: {
        ...baseCore.FS,
        mkdirTree() {},
        readdir: () => [],
        analyzePath: (p) => ({ exists: existingFiles.has(p) }),
        writeFile: (p) => existingFiles.add(p),
        syncfs(_populate, cb) { cb(null); },
      },
      ccall: (name, _ret, _types, args) => {
        if (name === 'tp_load_soundfont') loadedSoundfonts.push(args[0]);
        return 1;
      },
    };

    const player = new MIDIPlayer(core, 44100, 256);
    player.audioNode = { context: { state: 'suspended' } };

    // Start slow download for slow.sf2, then immediately switch to already-cached fast.sf2
    player.setParameter('soundfont', 'slow.sf2');
    player.setParameter('soundfont', 'fast.sf2');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(loadedSoundfonts, ['/soundfonts/fast.sf2']);

    // Late handleFileSystemReady() must not overwrite the already-selected soundfont
    player.handleFileSystemReady();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(player.getParameter('soundfont'), 'fast.sf2');
    assert.deepEqual(loadedSoundfonts, ['/soundfonts/fast.sf2']);

    // Resolve slow.sf2 fetch after fast.sf2 is already active -> must be ignored
    assert.equal(pendingFetches.length, 1);
    pendingFetches[0].resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(loadedSoundfonts, ['/soundfonts/fast.sf2']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MIDIPlayer prevents suspended default SoundFont load from overwriting custom bank on cold load', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const existingFiles = new Set(['/soundfonts/gmgsx-plus.sf2', '/soundfonts/user/Chippy_Bank_GM.sf2']);
  const loadedSoundfonts = [];
  let resolveSuspend;

  const baseCore = createMockMidiCore();
  const core = {
    ...baseCore,
    FS: {
      ...baseCore.FS,
      mkdirTree() {},
      readdir: () => ['Chippy_Bank_GM.sf2'],
      analyzePath: (p) => ({ exists: p === '/soundfonts/user/' || existingFiles.has(p) }),
    },
    _tp_set_ch10_melodic() {},
    ccall: (name, _ret, _types, args) => {
      if (name === 'tp_load_soundfont') loadedSoundfonts.push(args[0]);
      return 1;
    },
  };

  const player = new MIDIPlayer(core, 44100, 256);
  const audioCtx = {
    state: 'running',
    suspend() {
      this.state = 'suspended';
      return new Promise(resolve => { resolveSuspend = resolve; });
    },
    resume() {
      this.state = 'running';
      return Promise.resolve();
    },
  };
  player.audioNode = { context: audioCtx };

  // 1. handleFileSystemReady starts default bank load and pauses on audioCtx.suspend().
  player.handleFileSystemReady();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof resolveSuspend, 'function');
  assert.deepEqual(loadedSoundfonts, []);

  // 2. Cold-link loadData loads Chippy_Bank_GM.sf2 while audioCtx is already suspended.
  const midiBuf = buildFormat1Midi([[[0, 0x90, 60, 100], [480, 0x80, 60, 0]]]);
  player.fetchCatalogMetadata = async () => ({
    soundfont: 'http://localhost:8080/catalog/Mobile%20Ringtones/Nokia/3510/Chippy_Bank_GM.sf2',
  });
  await player.loadData(midiBuf, 'Mobile Ringtones/Nokia/3510/Track1.mid', {});
  // loadData must have awaited Chippy_Bank_GM.sf2 before resolving and starting playback.
  assert.deepEqual(loadedSoundfonts, ['/soundfonts/user/Chippy_Bank_GM.sf2']);
  assert.equal(player.getParameter('soundfont'), 'user/Chippy_Bank_GM.sf2');

  // 3. Stale suspend() from handleFileSystemReady resolves -> must NOT overwrite FluidLite.
  resolveSuspend();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loadedSoundfonts, ['/soundfonts/user/Chippy_Bank_GM.sf2']);
});

test('MIDIPlayer falls back to default SoundFont when a pinned user or remote SoundFont is missing', async () => {
  const { default: MIDIPlayer } = await import('../src/players/MIDIPlayer');
  const existingFiles = new Set(['/soundfonts/gmgsx-plus.sf2']);
  const loadedSoundfonts = [];
  const fetchedUrls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    return new Response(null, { status: 404, statusText: 'Not Found' });
  };

  try {
    const baseCore = createMockMidiCore();
    const core = {
      ...baseCore,
      FS: {
        ...baseCore.FS,
        mkdirTree() {},
        readdir: () => [],
        analyzePath: (p) => ({ exists: existingFiles.has(p) }),
      },
      _tp_set_ch10_melodic() {},
      ccall: (name, _ret, _types, args) => {
        if (name === 'tp_load_soundfont') loadedSoundfonts.push(args[0]);
        return 1;
      },
    };

    const player = new MIDIPlayer(core, 44100, 256);
    player.audioNode = { context: { state: 'suspended' } };
    const defaultSf2 = player.getParamDefault('soundfont');
    existingFiles.add(`/soundfonts/${defaultSf2}`);
    player.fetchCatalogMetadata = async () => ({});

    const midiBuf = buildFormat1Midi([[[0, 0x90, 60, 100], [480, 0x80, 60, 0]]]);

    // 1. Missing pinned user/ soundfont falls back locally without issuing a 404 fetch
    await player.loadData(midiBuf, 'MIDI/Track1.mid', { 'midi.soundfont': 'user/Watching-Birds.sf2' });
    assert.deepEqual(fetchedUrls, []);
    assert.deepEqual(loadedSoundfonts, [`/soundfonts/${defaultSf2}`]);
    assert.equal(player.getParameter('soundfont'), defaultSf2);

    // 2. Subsequent track with same stale pin skips reloading already-active default bank
    await player.loadData(midiBuf, 'MIDI/Track2.mid', { 'midi.soundfont': 'user/Watching-Birds.sf2' });
    assert.deepEqual(loadedSoundfonts, [`/soundfonts/${defaultSf2}`]);

    // 3. Missing remote built-in soundfont (404) also falls back to default instead of rejecting loadData
    await player.loadData(midiBuf, 'MIDI/Track3.mid', { 'midi.soundfont': 'nonexistent-remote.sf2' });
    assert.equal(fetchedUrls.length, 1);
    assert.equal(player.getParameter('soundfont'), defaultSf2);
    assert.equal(loadedSoundfonts[loadedSoundfonts.length - 1], `/soundfonts/${defaultSf2}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('XMPPlayer applies modStereoWidth only to .mod files while keeping UI param state across formats', async () => {
  const XMP_PLAYER_MIX = 1;
  const playerParams = { [XMP_PLAYER_MIX]: 100, 2: 1 };
  const core = {
    HEAPU8: new Uint8Array(64),
    _malloc: () => 0,
    _free() {},
    _xmp_create_context: () => 1,
    _xmp_load_module_from_memory: () => 0,
    _xmp_start_player: () => {
      playerParams[XMP_PLAYER_MIX] = 100;
      return 0;
    },
    _xmp_get_module_info() {},
    _xmp_get_frame_info() {},
    getValue: () => 0,
    UTF8ToString: () => '',
    _xmp_set_player: (_ctx, param, val) => {
      playerParams[param] = val;
      return 0;
    },
    _xmp_get_player: (_ctx, param) => playerParams[param],
    _xmp_set_tempo_factor() {},
    _xmp_channel_mute: () => 0,
    _xmp_stop_module() {},
  };

  const player = new XMPPlayer(core, 44100, 256);
  const data = new Uint8Array([1, 2, 3, 4]);

  // 1. Default value (0.7) is applied to .mod files
  await player.loadData(data, 'ModArchives/classic.mod', {});
  assert.equal(player.getParameter('modStereoWidth'), 0.7);
  assert.equal(playerParams[XMP_PLAYER_MIX], 70);

  // 2. Live adjustment updates XMP_PLAYER_MIX on .mod files (including 0 = mono and 1 = full)
  player.setParameter('modStereoWidth', 0);
  assert.equal(player.getParameter('modStereoWidth'), 0);
  assert.equal(playerParams[XMP_PLAYER_MIX], 0);

  player.setParameter('modStereoWidth', 1);
  assert.equal(player.getParameter('modStereoWidth'), 1);
  assert.equal(playerParams[XMP_PLAYER_MIX], 100);

  // 3. Pinned xmp.modStereoWidth applies to uppercase .MOD files too
  await player.loadData(data, 'ModArchives/AMIGA.MOD', { 'xmp.modStereoWidth': 0.45 });
  assert.equal(player.getParameter('modStereoWidth'), 0.45);
  assert.equal(playerParams[XMP_PLAYER_MIX], 45);

  // 4. Non-.mod formats keep XMP_PLAYER_MIX at 100 even when xmp.modStereoWidth is pinned or changed live
  for (const filepath of ['ModArchives/track.xm', 'ModArchives/track.s3m', 'ModArchives/track.it']) {
    await player.loadData(data, filepath, { 'xmp.modStereoWidth': 0.25 });
    assert.equal(player.getParameter('modStereoWidth'), 0.25);
    assert.equal(playerParams[XMP_PLAYER_MIX], 100);

    player.setParameter('modStereoWidth', 0.1);
    assert.equal(player.getParameter('modStereoWidth'), 0.1);
    assert.equal(playerParams[XMP_PLAYER_MIX], 100);
  }
});
