const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const { SOURCES, ensureSourceSchema, songIdFromMd5 } = require('../server/sources.js');

function createTestDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT UNIQUE
    );
    CREATE TABLE music (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      directory_id INTEGER,
      filename TEXT,
      path TEXT UNIQUE,
      extension TEXT,
      song_id TEXT,
      title TEXT,
      artist TEXT,
      contributor TEXT,
      game TEXT,
      system TEXT,
      copyright TEXT,
      file_size INTEGER,
      mtime TEXT,
      raw_meta TEXT,
      image_id INTEGER,
      text_ids TEXT,
      soundfont TEXT,
      md5 TEXT,
      sort_order INTEGER DEFAULT 0
    );
    CREATE INDEX idx_music_songid ON music(song_id);

    CREATE TABLE playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      title TEXT,
      created_at INTEGER,
      modified_at INTEGER,
      type TEXT,
      items TEXT
    );
  `);
  ensureSourceSchema(db);
  return db;
}

test('songIdFromMd5 matches base64url[:8] of raw MD5 digest', () => {
  const payload = Buffer.from('chip-player-js-md5-test');
  const md5Hex = crypto.createHash('md5').update(payload).digest('hex');
  const expected = crypto.createHash('md5').update(payload).digest().toString('base64url').substring(0, 8);

  assert.equal(songIdFromMd5(md5Hex), expected);
  assert.equal(songIdFromMd5(md5Hex).length, 8);
});

test('ensureSourceSchema adds old_song_id column and partial index', () => {
  const db = createTestDb();
  const cols = new Set(db.prepare('PRAGMA table_info(music)').all().map((c) => c.name));
  assert.ok(cols.has('old_song_id'));

  const idx = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_music_old_songid'"
  ).get();
  assert.ok(idx && idx.sql.includes('WHERE old_song_id IS NOT NULL'));
  db.close();
});

test('GLOB lookup is case-sensitive, treats underscore literally, and prioritizes live song_id over old_song_id', () => {
  const db = createTestDb();
  const insert = db.prepare(`
    INSERT INTO music (filename, path, extension, song_id, old_song_id, source_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  insert.run('a.mod', 'Local/a.mod', 'mod', 'Ab_12345', 'Old_A111', SOURCES.LOCAL);
  insert.run('b.mod', 'Local/b.mod', 'mod', 'abX12345', 'Ab_12345', SOURCES.LOCAL);
  insert.run('ext.mod', 'modarchive.org/ext.mod', 'mod', 'Ext_9999', null, SOURCES.MODARCHIVE);

  const getSongByIdStmt = db.prepare(`
    SELECT m.song_id, m.path
    FROM music m
    WHERE m.song_id GLOB ?
    ORDER BY m.source_id ASC
    LIMIT 1
  `);
  const getSongByOldIdStmt = db.prepare(`
    SELECT m.song_id, m.path
    FROM music m
    WHERE m.old_song_id GLOB ?
    ORDER BY m.source_id ASC
    LIMIT 1
  `);

  // Underscore in GLOB is literal (must NOT match 'AbX12345'), and case-sensitive
  assert.equal(getSongByIdStmt.get('Ab_12345*')?.path, 'Local/a.mod');
  assert.equal(getSongByIdStmt.get('ab_12345*'), undefined);

  // Live song_id takes priority over another row's old_song_id
  const liveFirst = getSongByIdStmt.get('Ab_12345*') || getSongByOldIdStmt.get('Ab_12345*');
  assert.equal(liveFirst.path, 'Local/a.mod');

  // Legacy old_song_id resolves when live song_id misses
  const legacyHit = getSongByIdStmt.get('Old_A111*') || getSongByOldIdStmt.get('Old_A111*');
  assert.equal(legacyHit.song_id, 'Ab_12345');
  assert.equal(legacyHit.path, 'Local/a.mod');

  // Verify GLOB uses index search (not full scan)
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT song_id FROM music WHERE old_song_id GLOB 'Old_A111*'").all();
  assert.ok(plan.some((p) => p.detail.includes('SEARCH') && p.detail.includes('idx_music_old_songid')));

  db.close();
});

test('removeFavoriteByPathStmt removes reconciled favorites by songId while preserving null-songId entries', () => {
  const db = createTestDb();
  const initialItems = [
    { songId: 'MD5_AAA1', path: 'ModArchives/song.xm', mtime: 100 },
    { songId: 'MD5_BBB2', path: 'Contemporary/other.xm', mtime: 101 },
    { path: 'Legacy/no-song-id.mid', mtime: 102 },
  ];
  db.prepare(
    "INSERT INTO playlists (user_id, title, created_at, modified_at, type, items) VALUES ('u1', 'Favorites', 1, 1, 'favorites', ?)"
  ).run(JSON.stringify(initialItems));

  const removeFavoriteByPathStmt = db.prepare(`
    UPDATE playlists
    SET items = (
      SELECT json_group_array(json(value))
      FROM json_each(items)
      WHERE json_extract(value, '$.path') IS NOT @path
        AND (@songId IS NULL OR json_extract(value, '$.songId') IS NOT @songId)
    ),
    modified_at = @now
    WHERE user_id = @userId AND type = 'favorites'
  `);

  // Unfavorite using reconciled path (modarchive.org/...) + shared songId 'MD5_AAA1'
  removeFavoriteByPathStmt.run({
    userId: 'u1',
    path: 'modarchive.org/A/Artist/song.xm',
    songId: 'MD5_AAA1',
    now: 200,
  });

  const after = JSON.parse(db.prepare("SELECT items FROM playlists WHERE user_id = 'u1'").get().items);
  assert.equal(after.length, 2);
  assert.equal(after[0].songId, 'MD5_BBB2');
  assert.equal(after[1].path, 'Legacy/no-song-id.mid');

  // Remove the null-songId entry by path with songId = null
  removeFavoriteByPathStmt.run({
    userId: 'u1',
    path: 'Legacy/no-song-id.mid',
    songId: null,
    now: 201,
  });

  const after2 = JSON.parse(db.prepare("SELECT items FROM playlists WHERE user_id = 'u1'").get().items);
  assert.equal(after2.length, 1);
  assert.equal(after2[0].songId, 'MD5_BBB2');

  db.close();
});
