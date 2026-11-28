const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SOURCES, ensureSourceSchema, resolveAudioUrl } = require('../server/sources.js');

test('resolveAudioUrl resolves local tracks with per-segment encoding', () => {
  const url = resolveAudioUrl(
    { path: 'MIDI/Journey/Send Her My Love #1 (100%).mid', source_id: SOURCES.LOCAL },
    'http://localhost:8080/catalog/'
  );
  assert.equal(
    url,
    'http://localhost:8080/catalog/MIDI/Journey/Send%20Her%20My%20Love%20%231%20(100%25).mid'
  );
});

test('resolveAudioUrl resolves ModArchive tracks with external_id and encoded filename fragment', () => {
  const url = resolveAudioUrl({
    path: 'modarchive.org/MOD/Artist Name/cool #1.mod',
    filename: 'cool #1.mod',
    source_id: SOURCES.MODARCHIVE,
    external_id: 35302,
  });
  assert.equal(
    url,
    'https://api.modarchive.org/downloads.php?moduleid=35302#cool%20%231.mod'
  );
});

test('resolveAudioUrl resolves Modland tracks and encodes # and spaces per segment', () => {
  const url = resolveAudioUrl({
    path: 'modland.com/Protracker/4-Mat/acid #1 (50%).mod',
    source_id: SOURCES.MODLAND,
  });
  assert.equal(
    url,
    'https://modland.com/pub/modules/Protracker/4-Mat/acid%20%231%20(50%25).mod'
  );
});

test('ensureSourceSchema adds sources table and music columns idempotently', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE music (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT UNIQUE NOT NULL
    );
  `);

  ensureSourceSchema(db);
  ensureSourceSchema(db);

  const sources = db.prepare('SELECT id, name FROM sources ORDER BY id').all();
  assert.deepEqual(sources, [
    { id: 0, name: 'local' },
    { id: 1, name: 'modarchive.org' },
    { id: 2, name: 'modland.com' },
  ]);

  const cols = db.prepare('PRAGMA table_info(music)').all().map((c) => c.name);
  assert.ok(cols.includes('source_id'));
  assert.ok(cols.includes('external_id'));
  db.close();
});
