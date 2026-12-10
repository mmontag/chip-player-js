const path = require('path');

const SOURCES = {
  LOCAL: 0,
  MODARCHIVE: 1,
  MODLAND: 2,
};

const SOURCE_RECORDS = [
  [SOURCES.LOCAL, 'local'],
  [SOURCES.MODARCHIVE, 'modarchive.org'],
  [SOURCES.MODLAND, 'modland.com'],
];

const EXTERNAL_ROOT_DIRS = new Set(
  SOURCE_RECORDS.filter(([id]) => id !== SOURCES.LOCAL).map(([, name]) => name)
);

const MODARCHIVE_DOWNLOAD_BASE = 'https://api.modarchive.org/downloads.php?moduleid=';
const MODLAND_PUBLIC_BASE = 'https://modland.com/pub/modules/';

function songIdFromMd5(md5) {
  return Buffer.from(md5, 'hex').toString('base64url').substring(0, 8);
}

function encodePath(p) {
  return String(p)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function ensureSourceSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY,
      name TEXT UNIQUE NOT NULL
    );
  `);

  const insertSource = db.prepare('INSERT OR IGNORE INTO sources (id, name) VALUES (?, ?)');
  for (const [id, name] of SOURCE_RECORDS) {
    insertSource.run(id, name);
  }

  const columns = new Set(db.prepare('PRAGMA table_info(music)').all().map((col) => col.name));
  if (!columns.has('source_id')) {
    db.exec('ALTER TABLE music ADD COLUMN source_id INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.has('external_id')) {
    db.exec('ALTER TABLE music ADD COLUMN external_id INTEGER');
  }
  // Temporary legacy SHA-256 song_id column for old ?play= / /preview links (NULL for external tracks).
  if (!columns.has('old_song_id')) {
    db.exec('ALTER TABLE music ADD COLUMN old_song_id TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_music_source ON music(source_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_music_old_songid ON music(old_song_id) WHERE old_song_id IS NOT NULL');
}

function resolveAudioUrl(row, localCatalogUrl = '') {
  const sourceId = row.source_id ?? SOURCES.LOCAL;

  if (sourceId === SOURCES.LOCAL) {
    const base = String(localCatalogUrl).replace(/\/+$/, '');
    return `${base}/${encodePath(row.path)}`;
  }

  if (sourceId === SOURCES.MODARCHIVE) {
    if (row.external_id == null) {
      throw new Error(`Missing external_id for ModArchive track: ${row.path}`);
    }
    const filename = row.filename || path.posix.basename(row.path);
    return `${MODARCHIVE_DOWNLOAD_BASE}${row.external_id}#${encodeURIComponent(filename)}`;
  }

  if (sourceId === SOURCES.MODLAND) {
    const prefix = 'modland.com/';
    const relPath = row.path.startsWith(prefix) ? row.path.slice(prefix.length) : row.path;
    return `${MODLAND_PUBLIC_BASE}${encodePath(relPath)}`;
  }

  throw new Error(`Unknown source_id: ${sourceId}`);
}

module.exports = {
  SOURCES,
  SOURCE_RECORDS,
  EXTERNAL_ROOT_DIRS,
  MODARCHIVE_DOWNLOAD_BASE,
  MODLAND_PUBLIC_BASE,
  songIdFromMd5,
  encodePath,
  ensureSourceSchema,
  resolveAudioUrl,
};
