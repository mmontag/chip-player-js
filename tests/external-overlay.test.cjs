const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const { SOURCES, EXTERNAL_ROOT_DIRS, ensureSourceSchema, songIdFromMd5 } = require('../server/sources.js');
const {
  resolveOverlayDir,
  isRuntimeOverlayFile,
  syncOverlayToCatalog,
  loadLocalOverlay,
} = require('../scripts/external-overlay.js');
const {
  mergeRemoteAndOverlayTracks,
  buildDirectoryTree,
  ingestIntoCatalog,
} = require('../scripts/import-external.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chip-overlay-test-'));
}

function createInMemoryCatalogDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT UNIQUE
    );
    CREATE TABLE texts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT UNIQUE,
      content TEXT
    );
    CREATE TABLE directories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id INTEGER,
      name TEXT,
      path TEXT UNIQUE,
      image_id INTEGER,
      text_ids TEXT,
      sort_order INTEGER DEFAULT 0,
      count INTEGER DEFAULT 0,
      total_size INTEGER DEFAULT 0,
      mtime TEXT
    );
    CREATE TABLE music (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      directory_id INTEGER,
      filename TEXT,
      path TEXT UNIQUE,
      extension TEXT,
      song_id TEXT,
      old_song_id TEXT,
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
    CREATE VIRTUAL TABLE music_fts USING fts5(
      title, artist, game, system, filename, path,
      content='music', content_rowid='id', prefix='1 2 3'
    );
    INSERT INTO directories (parent_id, name, path, image_id, text_ids, sort_order, count, total_size, mtime)
    VALUES (NULL, 'ROOT', '', NULL, '[]', 0, 0, 0, '2026-01-01T00:00:00.000Z');
  `);
  ensureSourceSchema(db);
  return db;
}

test('EXTERNAL_ROOT_DIRS contains external archive roots only', () => {
  assert.ok(EXTERNAL_ROOT_DIRS.has('modarchive.org'));
  assert.ok(EXTERNAL_ROOT_DIRS.has('modland.com'));
  assert.ok(!EXTERNAL_ROOT_DIRS.has('local'));
  assert.equal(resolveOverlayDir('/Users/montag/Music', 'modland.com'), '/Users/montag/Music/modland.com-local');
  assert.equal(resolveOverlayDir('/Users/montag/Music', 'modarchive.org'), '/Users/montag/Music/modarchive.org-local');
});

test('isRuntimeOverlayFile allows audio, images, and text sidecars while rejecting dotfiles and .psd', () => {
  assert.equal(isRuntimeOverlayFile('song.mod'), true);
  assert.equal(isRuntimeOverlayFile('tune.nsf'), true);
  assert.equal(isRuntimeOverlayFile('modland_logo_exocet.jpg'), true);
  assert.equal(isRuntimeOverlayFile('readme.txt'), true);
  assert.equal(isRuntimeOverlayFile('info.nfo'), true);
  assert.equal(isRuntimeOverlayFile('modland_logo_exocet.psd'), false);
  assert.equal(isRuntimeOverlayFile('.DS_Store'), false);
  assert.equal(isRuntimeOverlayFile('archive.zip'), false);
});

test('loadLocalOverlay and syncOverlayToCatalog mirror runtime files, hash MD5/SHA-256, and prune stale files', () => {
  const tmp = makeTempDir();
  try {
    const overlayDir = path.join(tmp, 'modland.com-local');
    const targetDir = path.join(tmp, 'Chip Archive', 'modland.com');
    const comaDir = path.join(overlayDir, "coma's favorite Protracker", '4-Mat');
    fs.mkdirSync(comaDir, { recursive: true });

    const modPayload = Buffer.from('test-mod-binary-payload-1234');
    const modPath = path.join(comaDir, 'lff.mod');
    fs.writeFileSync(modPath, modPayload);
    const fixedTime = new Date('2019-05-19T12:00:00.000Z');
    fs.utimesSync(modPath, fixedTime, fixedTime);

    fs.writeFileSync(path.join(overlayDir, 'modland_logo_exocet.jpg'), Buffer.from('fake-jpg'));
    fs.writeFileSync(path.join(overlayDir, 'modland_logo_exocet.psd'), Buffer.from('source-psd'));
    fs.writeFileSync(path.join(overlayDir, '.DS_Store'), Buffer.from('junk'));
    fs.writeFileSync(path.join(comaDir, 'notes.txt'), 'Favorite track notes');

    // Sync dry-run does not create targetDir
    const dryStats = syncOverlayToCatalog(overlayDir, targetDir, { dryrun: true });
    assert.equal(dryStats.copied, 3); // lff.mod + jpg + notes.txt
    assert.equal(fs.existsSync(targetDir), false);

    // Real sync copies runtime files, skips .psd and .DS_Store, preserves mtime
    const sync1 = syncOverlayToCatalog(overlayDir, targetDir, { dryrun: false });
    assert.equal(sync1.copied, 3);
    assert.equal(sync1.skipped, 0);
    assert.ok(fs.existsSync(path.join(targetDir, 'modland_logo_exocet.jpg')));
    assert.ok(!fs.existsSync(path.join(targetDir, 'modland_logo_exocet.psd')));
    assert.ok(!fs.existsSync(path.join(targetDir, '.DS_Store')));
    const syncedStat = fs.statSync(path.join(targetDir, "coma's favorite Protracker", '4-Mat', 'lff.mod'));
    assert.ok(Math.abs(syncedStat.mtimeMs - fixedTime.getTime()) < 1000);

    // Second sync skips unchanged files
    const sync2 = syncOverlayToCatalog(overlayDir, targetDir, { dryrun: false });
    assert.equal(sync2.copied, 0);
    assert.equal(sync2.skipped, 3);

    // Stale file & empty dir in targetDir get pruned
    const staleDir = path.join(targetDir, 'StaleFolder');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'old.mod'), Buffer.from('stale'));
    const sync3 = syncOverlayToCatalog(overlayDir, targetDir, { dryrun: false });
    assert.equal(sync3.removed, 1);
    assert.equal(sync3.removedDirs, 1);
    assert.ok(!fs.existsSync(staleDir));

    // loadLocalOverlay computes MD5 songId, SHA-256 oldSongId, and sidecars
    const overlay = loadLocalOverlay('modland.com', overlayDir);
    assert.equal(overlay.tracks.length, 1);
    const track = overlay.tracks[0];
    const expectedMd5 = crypto.createHash('md5').update(modPayload).digest('hex');
    const expectedOldId = crypto.createHash('sha256').update(modPayload).digest().toString('base64url').substring(0, 8);
    assert.equal(track.path, "modland.com/coma's favorite Protracker/4-Mat/lff.mod");
    assert.equal(track.md5, expectedMd5);
    assert.equal(track.songId, songIdFromMd5(expectedMd5));
    assert.equal(track.oldSongId, expectedOldId);
    assert.equal(track.sourceId, SOURCES.LOCAL);
    assert.equal(overlay.dirImages.get('modland.com'), 'modland.com/modland_logo_exocet.jpg');
    assert.deepEqual(
      overlay.dirTexts.get("modland.com/coma's favorite Protracker/4-Mat"),
      ['Favorite track notes']
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('merge + buildDirectoryTree + ingestIntoCatalog inherit root art across remote and overlay tracks and cleanly re-import', () => {
  const db = createInMemoryCatalogDb();
  try {
    // Seed an unrelated local directory + track to ensure external re-import never deletes it
    const otherDirId = db.prepare(
      "INSERT INTO directories (parent_id, name, path, sort_order, count, total_size, mtime) VALUES (1, 'Contemporary', 'Contemporary', 0, 1, 100, '2026-01-01')"
    ).run().lastInsertRowid;
    db.prepare(`
      INSERT INTO music (directory_id, filename, path, extension, song_id, old_song_id, title, file_size, md5, source_id)
      VALUES (?, 'keep.mod', 'Contemporary/keep.mod', 'mod', 'KEEP0001', 'OLDKEEP1', 'Keep', 100, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0)
    `).run(otherDirId);

    const remoteTracks = [
      {
        dirPath: 'modland.com/Protracker/ArtistA',
        filename: 'remote.mod',
        path: 'modland.com/Protracker/ArtistA/remote.mod',
        extension: 'mod',
        songId: 'REM00001',
        title: 'Remote Tune',
        artist: 'ArtistA',
        system: 'Amiga',
        fileSize: 500,
        mtime: '2020-01-01T00:00:00.000Z',
        md5: '11111111111111111111111111111111',
        sourceId: SOURCES.MODLAND,
        externalId: 10,
      },
      // Exact path collision with overlay (overlay should win)
      {
        dirPath: 'modland.com/Nintendo Sound Format/Alex Mauer',
        filename: 'ca.nsf',
        path: 'modland.com/Nintendo Sound Format/Alex Mauer/ca.nsf',
        extension: 'nsf',
        songId: 'REM_COLL',
        title: 'Remote NSF',
        artist: 'Alex Mauer',
        system: 'NES',
        fileSize: 400,
        mtime: '2020-01-01T00:00:00.000Z',
        md5: '22222222222222222222222222222222',
        sourceId: SOURCES.MODLAND,
        externalId: 11,
      },
    ];

    const overlay = {
      tracks: [
        {
          dirPath: 'modland.com/Nintendo Sound Format/Alex Mauer',
          filename: 'ca.nsf',
          path: 'modland.com/Nintendo Sound Format/Alex Mauer/ca.nsf',
          extension: 'nsf',
          songId: 'LOC_OVER',
          oldSongId: 'OLD_OVER',
          title: 'Local Overlay NSF',
          artist: 'Alex Mauer',
          system: 'NES',
          fileSize: 400,
          mtime: '2019-05-19T00:00:00.000Z',
          md5: '33333333333333333333333333333333',
          sourceId: SOURCES.LOCAL,
          externalId: null,
        },
      ],
      dirImages: new Map([['modland.com', 'modland.com/modland_logo_exocet.jpg']]),
      dirTexts: new Map(),
    };

    const { tracks: merged, replacedCount } = mergeRemoteAndOverlayTracks(remoteTracks, overlay);
    assert.equal(replacedCount, 1);
    assert.equal(merged.length, 2);

    const dirs = buildDirectoryTree('modland.com', merged, overlay);
    // All dirs and both remote + overlay tracks inherit root logo
    assert.ok(dirs.every((d) => d.imagePath === 'modland.com/modland_logo_exocet.jpg'));
    assert.ok(merged.every((t) => t.imagePath === 'modland.com/modland_logo_exocet.jpg'));

    ingestIntoCatalog(db, [{ sourceId: SOURCES.MODLAND, rootName: 'modland.com', tracks: merged, dirs }], {
      pruneRawMeta: false,
      verbose: false,
    });

    const rows = db.prepare(`
      SELECT m.path, m.song_id, m.old_song_id, m.source_id, i.path AS image_path
      FROM music m
      LEFT JOIN images i ON m.image_id = i.id
      ORDER BY m.path
    `).all();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].path, 'Contemporary/keep.mod');
    assert.equal(rows[1].path, 'modland.com/Nintendo Sound Format/Alex Mauer/ca.nsf');
    assert.equal(rows[1].source_id, SOURCES.LOCAL);
    assert.equal(rows[1].song_id, 'LOC_OVER');
    assert.equal(rows[1].old_song_id, 'OLD_OVER');
    assert.equal(rows[1].image_path, 'modland.com/modland_logo_exocet.jpg');
    assert.equal(rows[2].path, 'modland.com/Protracker/ArtistA/remote.mod');
    assert.equal(rows[2].source_id, SOURCES.MODLAND);
    assert.equal(rows[2].old_song_id, null);
    assert.equal(rows[2].image_path, 'modland.com/modland_logo_exocet.jpg');

    // Re-importing with empty overlay removes prior merged local modland.com/ rows while preserving Contemporary/
    const dirsNoOverlay = buildDirectoryTree('modland.com', [remoteTracks[0]], null);
    ingestIntoCatalog(db, [{ sourceId: SOURCES.MODLAND, rootName: 'modland.com', tracks: [remoteTracks[0]], dirs: dirsNoOverlay }], {
      pruneRawMeta: false,
      verbose: false,
    });
    const afterReimport = db.prepare('SELECT path FROM music ORDER BY path').all().map((r) => r.path);
    assert.deepEqual(afterReimport, ['Contemporary/keep.mod', 'modland.com/Protracker/ArtistA/remote.mod']);
  } finally {
    db.close();
  }
});
