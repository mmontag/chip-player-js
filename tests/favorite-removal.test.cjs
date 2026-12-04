const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Database = require('better-sqlite3');

test('unfavoriting removes duplicate paths and keeps other favorites', () => {
  const source = fs.readFileSync('server/database.js', 'utf8');
  const match = source.match(/removeFavoriteByPathStmt: db\.prepare\(`([\s\S]*?)`\)/);
  assert.ok(match, 'favorite removal statement exists');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE playlists (user_id TEXT, type TEXT, items TEXT, modified_at INTEGER)');
    db.prepare('INSERT INTO playlists VALUES (?, ?, ?, ?)').run('user', 'favorites', JSON.stringify([
      { path: 'same.mid' }, { path: 'other.mid' }, { path: 'same.mid' },
    ]), 0);
    const stmt = db.prepare(match[1]);
    const result = stmt.run({ userId: 'user', path: 'same.mid', songId: null, now: 1 });
    assert.equal(result.changes, 1);
    assert.deepEqual(JSON.parse(db.prepare('SELECT items FROM playlists').get().items), [{ path: 'other.mid' }]);
    assert.equal(stmt.run({ userId: 'missing', path: 'same.mid', songId: null, now: 2 }).changes, 0);

    db.prepare('UPDATE playlists SET items = ? WHERE user_id = ?').run(JSON.stringify([
      { path: 'ModArchives/song.xm', songId: 'MD5_AAA1' },
      { path: 'other.mid', songId: 'MD5_BBB2' },
    ]), 'user');
    stmt.run({ userId: 'user', path: 'modarchive.org/A/Artist/song.xm', songId: 'MD5_AAA1', now: 3 });
    assert.deepEqual(
      JSON.parse(db.prepare('SELECT items FROM playlists').get().items),
      [{ path: 'other.mid', songId: 'MD5_BBB2' }]
    );
  } finally {
    db.close();
  }
});
