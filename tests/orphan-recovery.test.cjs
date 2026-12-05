const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const { SOURCES } = require('../server/sources');
const {
  parseNsfe,
  reconstructNsfSha256Candidates,
  buildCatalogPathIndex,
  resolveOrphanPath,
} = require('../scripts/build-orphan-recovery-map');
const { recoverPlaylistFavorites } = require('../scripts/recover-orphaned-users');

function buildSyntheticNsfe({ loadAddr, initAddr, playAddr, palNtsc, chips, totalSongs, startSong, title, artist, copyright, data }) {
  const chunks = [];
  const pushChunk = (id, payload) => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32LE(payload.length, 0);
    hdr.write(id, 4, 'ascii');
    chunks.push(hdr, payload);
  };

  const info = Buffer.alloc(10);
  info.writeUInt16LE(loadAddr, 0);
  info.writeUInt16LE(initAddr, 2);
  info.writeUInt16LE(playAddr, 4);
  info[6] = palNtsc;
  info[7] = chips;
  info[8] = totalSongs;
  info[9] = startSong;
  pushChunk('INFO', info);

  const auth = Buffer.from(`${title}\0${artist}\0${copyright}\0\0`, 'utf8');
  pushChunk('auth', auth);
  pushChunk('DATA', data);
  pushChunk('NEND', Buffer.alloc(0));

  return Buffer.concat([Buffer.from('NSFE', 'ascii'), ...chunks]);
}

function buildSyntheticNsf({ loadAddr, initAddr, playAddr, palNtsc, chips, totalSongs, startSong, ntscRate, palRate, title, artist, copyright, data }) {
  const buf = Buffer.alloc(128 + data.length);
  buf.write('NESM\x1a', 0, 'latin1');
  buf[5] = 1;
  buf[6] = totalSongs;
  buf[7] = startSong;
  buf.writeUInt16LE(loadAddr, 8);
  buf.writeUInt16LE(initAddr, 10);
  buf.writeUInt16LE(playAddr, 12);
  Buffer.from(title, 'utf8').subarray(0, 32).copy(buf, 0x0E);
  Buffer.from(artist, 'utf8').subarray(0, 32).copy(buf, 0x2E);
  Buffer.from(copyright, 'utf8').subarray(0, 32).copy(buf, 0x4E);
  buf.writeUInt16LE(ntscRate, 0x6E);
  buf.writeUInt16LE(palRate, 0x78);
  buf[0x7A] = palNtsc;
  buf[0x7B] = chips;
  data.copy(buf, 128);
  return buf;
}

test('parseNsfe and reconstructNsfSha256Candidates reproduce exact original NSF SHA-256', () => {
  const romData = Buffer.from([0x78, 0xA9, 0x00, 0x8D, 0x15, 0x40, 0x60]);
  const params = {
    loadAddr: 0x8000,
    initAddr: 0x8000,
    playAddr: 0x8003,
    palNtsc: 0,
    chips: 2,
    totalSongs: 1,
    startSong: 1,
    title: 'Test Track',
    artist: 'Test Artist',
    copyright: '2026',
    data: romData,
  };

  const nsfBuf = buildSyntheticNsf({ ...params, ntscRate: 0x411A, palRate: 0x4E20 });
  const expectedSha256Id = crypto.createHash('sha256').update(nsfBuf).digest().toString('base64url').substring(0, 8);

  const nsfeBuf = buildSyntheticNsfe(params);
  const chunks = parseNsfe(nsfeBuf);
  assert.ok(chunks.INFO && chunks.DATA && chunks.auth);

  const candidates = reconstructNsfSha256Candidates(nsfeBuf);
  assert.ok(candidates.includes(expectedSha256Id), `Expected ${expectedSha256Id} in candidates`);

  // Also verify against real 15_coffeezoneb.nsfe -> FxRGEmqx if local catalog is mounted
  const realPath = path.resolve(__dirname, '../catalog/Contemporary/fearofdark/The Coffee Zone/15_coffeezoneb.nsfe');
  if (fs.existsSync(realPath)) {
    const realCandidates = reconstructNsfSha256Candidates(fs.readFileSync(realPath));
    assert.ok(realCandidates.includes('FxRGEmqx'), 'Real 15_coffeezoneb.nsfe should reproduce FxRGEmqx');
  }
});

test('resolveOrphanPath handles .nsf->.nsfe, folder aliases, NFC/NFD, and Famicompo EntryXXX renames', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE music (
      song_id TEXT,
      path TEXT UNIQUE,
      extension TEXT,
      source_id INTEGER
    );
  `);
  const ins = db.prepare('INSERT INTO music VALUES (?, ?, ?, ?)');
  ins.run('ID_PICO', 'Contemporary/8 Bit Music Power/02 PICO MY HEART.nsfe', 'nsfe', SOURCES.LOCAL);
  ins.run('ID_FAM_NSFE', 'Famicompo (NSFE)/pico4 (2019)/best/02 - Second Nature.nsfe', 'nsfe', SOURCES.LOCAL);
  ins.run('ID_FAM_PATCH', 'Famicompo/pico3 (2017)/best/01 - Approaching Your Fate.nsf', 'nsf', SOURCES.LOCAL);
  ins.run('ID_FAM_ENTRY', 'Famicompo/pico1 (2014)/cover/002 - Super Song.nsf', 'nsf', SOURCES.LOCAL);
  ins.run('ID_VIRT', 'Contemporary/Virt (Jake Kaufman)/fx4/01.nsfe', 'nsfe', SOURCES.LOCAL);
  ins.run('ID_UBIK', 'Contemporary/2A03 Puritans/02 - Garten.nsfe', 'nsfe', SOURCES.LOCAL);

  const index = buildCatalogPathIndex(db);
  db.close();

  assert.equal(
    resolveOrphanPath('Contemporary/8 Bit Music Power/02 PICO MY HEART.nsf', index).row.song_id,
    'ID_PICO'
  );
  assert.equal(
    resolveOrphanPath('Famicompo/pico4 (2019)/best/02 - Second Nature.nsf', index).row.song_id,
    'ID_FAM_NSFE'
  );
  assert.equal(
    resolveOrphanPath('Contemporary/Virt/fx4/01.nsf', index).row.song_id,
    'ID_VIRT'
  );
  assert.equal(
    resolveOrphanPath('/Ubiktune/2A03 Puritans/02 - Garten.nsf', index).row.song_id,
    'ID_UBIK'
  );
  assert.equal(
    resolveOrphanPath('Famicompo/pico3 (2017)/best/01 - Approaching Your Fate.nsf', index, { includeFamicompo: true }).row.song_id,
    'ID_FAM_PATCH'
  );
  assert.equal(
    resolveOrphanPath('Famicompo/pico3 (2017)/best/01 - Approaching Your Fate.nsf', index, { includeFamicompo: false }),
    null
  );
  assert.equal(
    resolveOrphanPath('Famicompo/pico1 (2014)/cover/Entry002.nsf', index, { includeFamicompo: true }).row.song_id,
    'ID_FAM_ENTRY'
  );
  assert.equal(
    resolveOrphanPath('Famicompo/pico2014/cover/Entry002.nsf', index, { includeFamicompo: true }).row.song_id,
    'ID_FAM_ENTRY'
  );
});

test('recoverPlaylistFavorites rewrites orphaned favorites, deduplicates collisions preserving earliest mtime, and leaves live IDs untouched', () => {
  const bySongId = {
    OLD_NSF1: { songId: 'NEW_MD51', path: 'Contemporary/a.nsfe', layer: 'nsfe_crypto' },
    OLD_NSF2: { songId: 'NEW_MD52', path: 'Contemporary/b.nsfe', layer: 'nsf_to_nsfe_path' },
    LIVE_ID: { songId: 'WRONG_ID', path: 'should/not/apply.nsfe', layer: 'nsfe_crypto' },
  };
  const liveIds = new Set(['NEW_MD51', 'NEW_MD52', 'LIVE_ID']);

  const items = [
    { songId: 'OLD_NSF1', path: 'Contemporary/a.nsf', mtime: 100 },
    { songId: 'LIVE_ID', path: 'Local/live.mid', mtime: 150 },
    { songId: 'NEW_MD51', path: 'Contemporary/a.nsfe', mtime: 250 }, // user already re-favorited .nsfe
    { songId: 'OLD_NSF2', path: 'Contemporary/b.nsf', mtime: 300 },
    { songId: 'UNMAPPED', path: 'Gone/x.nsf', mtime: 400 },
  ];

  const res = recoverPlaylistFavorites(items, bySongId, { liveIds });
  assert.equal(res.changed, true);
  assert.equal(res.recoveredCount, 2);
  assert.equal(res.duplicatesMerged, 1);
  assert.equal(res.items.length, 4);
  assert.deepEqual(res.items[0], { songId: 'NEW_MD51', path: 'Contemporary/a.nsfe', mtime: 100 });
  assert.deepEqual(res.items[1], { songId: 'LIVE_ID', path: 'Local/live.mid', mtime: 150 });
  assert.deepEqual(res.items[2], { songId: 'NEW_MD52', path: 'Contemporary/b.nsfe', mtime: 300 });
  assert.deepEqual(res.items[3], { songId: 'UNMAPPED', path: 'Gone/x.nsf', mtime: 400 });

  // Also test reverse order (live favorite first, orphaned older favorite second)
  const rev = recoverPlaylistFavorites(
    [
      { songId: 'NEW_MD51', path: 'Contemporary/a.nsfe', mtime: 250 },
      { songId: 'OLD_NSF1', path: 'Contemporary/a.nsf', mtime: 100 },
    ],
    bySongId,
    { liveIds }
  );
  assert.equal(rev.duplicatesMerged, 1);
  assert.equal(rev.items.length, 1);
  assert.equal(rev.items[0].mtime, 100);
});
