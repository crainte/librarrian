import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const path = process.env.DB_PATH ?? "./data/librarrian.db";
mkdirSync(dirname(path), { recursive: true });

export const db = new DatabaseSync(path);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 15000;   -- wait for another writer instead of failing at once
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS instances (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('sonarr','radarr','bazarr','qbittorrent','rtorrent')),
  name       TEXT NOT NULL,
  url        TEXT NOT NULL DEFAULT '',
  api_key    TEXT NOT NULL DEFAULT '',          -- API key, or the password for a torrent client
  username   TEXT NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Last connection test and sync outcome, one row per instance.
CREATE TABLE IF NOT EXISTS instance_state (
  instance_id    TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
  reachable      INTEGER,
  version        TEXT,
  error          TEXT,
  tested_at      TEXT,
  sync_status    TEXT NOT NULL DEFAULT 'idle',   -- idle | running | ok | failed
  sync_stage     TEXT,
  sync_done      INTEGER NOT NULL DEFAULT 0,
  sync_total     INTEGER NOT NULL DEFAULT 0,
  sync_started   TEXT,
  sync_finished  TEXT,
  sync_error     TEXT
);

-- A series or movie as the arr knows it.
CREATE TABLE IF NOT EXISTS media (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  ext_id      INTEGER NOT NULL,
  title       TEXT NOT NULL,
  year        INTEGER,
  path        TEXT,
  monitored   INTEGER,
  PRIMARY KEY (instance_id, ext_id)
);

-- Added after first release: the title's original language as the arr names it (e.g. Japanese).
-- (Migration below.)

-- A file the arr says exists (episode file or movie file).
CREATE TABLE IF NOT EXISTS files (
  instance_id    TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  ext_id         INTEGER NOT NULL,
  media_ext_id   INTEGER NOT NULL,
  path           TEXT NOT NULL,
  size           INTEGER,
  runtime_secs   INTEGER,
  quality        TEXT,
  audio_langs    TEXT,   -- JSON array
  sub_langs      TEXT,   -- JSON array
  video_codec    TEXT,
  synced_at      TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (instance_id, ext_id)
);
-- Translate a path as an arr sees it (remote) into one this server can read (local).
CREATE TABLE IF NOT EXISTS path_maps (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  remote TEXT NOT NULL UNIQUE,
  local  TEXT NOT NULL
);

-- Library root folders each arr manages. The orphan check only looks inside these.
CREATE TABLE IF NOT EXISTS root_folders (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  PRIMARY KEY (instance_id, path)
);

-- ffprobe results by file, so unchanged files are not probed again. Keyed by the path as the arr reports it.
CREATE TABLE IF NOT EXISTS file_probes (
  path      TEXT PRIMARY KEY,
  size      INTEGER NOT NULL,
  mtime_ms  INTEGER NOT NULL,
  result    TEXT NOT NULL,   -- JSON ProbeResult
  probed_at TEXT NOT NULL
);

-- Everything that happens, kept even after the thing it was about is deleted (so names are stored as text).
CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT NOT NULL,
  category      TEXT NOT NULL,   -- job | instance | rule | paths
  title         TEXT NOT NULL,
  detail        TEXT,
  status        TEXT NOT NULL DEFAULT 'info',   -- info | ok | failed
  instance_name TEXT,
  trigger       TEXT NOT NULL DEFAULT 'manual'  -- manual | schedule
);
CREATE INDEX IF NOT EXISTS events_at ON events(id DESC);

-- One optional cron schedule per job type. No row means never scheduled.
CREATE TABLE IF NOT EXISTS schedules (
  job_type TEXT PRIMARY KEY,
  cron     TEXT NOT NULL,
  enabled  INTEGER NOT NULL DEFAULT 0
);

-- Per-item search state: excluded by hand, and the point from which attempts are counted (set when restored).
CREATE TABLE IF NOT EXISTS search_state (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  subject     INTEGER NOT NULL,
  manual      INTEGER NOT NULL DEFAULT 0,
  baseline_at TEXT,
  PRIMARY KEY (instance_id, subject)
);

-- Small key/value settings (search batch size and cooldown).
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Read-only rTorrent cleanup audit configuration and latest snapshot, per instance.
CREATE TABLE IF NOT EXISTS rtorrent_audits (
  instance_id TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
  config      TEXT NOT NULL,
  last_run    TEXT,
  results     TEXT,
  unknown     INTEGER NOT NULL DEFAULT 0
);

-- What Bazarr says about each file it manages, keyed by the file path as Bazarr (and the arrs) report it.
CREATE TABLE IF NOT EXISTS bazarr_files (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  monitored   INTEGER NOT NULL,
  profile_id  INTEGER,
  subs        TEXT NOT NULL,   -- JSON [{lang, embedded, forced, hi}]
  missing     TEXT NOT NULL,   -- JSON [lang code] Bazarr still wants
  PRIMARY KEY (instance_id, path)
);

-- Last audit outcome and live progress, one row per instance.
CREATE TABLE IF NOT EXISTS audit_state (
  instance_id TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'idle',   -- idle | running | ok | failed
  done        INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  started_at  TEXT,
  finished_at TEXT,
  error       TEXT
);

-- History of every sync and audit run, manual or scheduled.
CREATE TABLE IF NOT EXISTS jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,                 -- sync | audit
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  status      TEXT NOT NULL,                 -- running | ok | failed
  trigger     TEXT NOT NULL DEFAULT 'manual',
  summary     TEXT,
  error       TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS jobs_recent ON jobs(started_at DESC);

-- Per-rule overrides. No row means the rule's defaults apply.
CREATE TABLE IF NOT EXISTS rule_settings (
  rule_id  TEXT PRIMARY KEY,
  enabled  INTEGER NOT NULL DEFAULT 1,
  severity TEXT CHECK (severity IN ('critical','high','medium','low'))
);

-- One row per problem. Never deleted: a problem that stops being detected is stamped resolved.
CREATE TABLE IF NOT EXISTS findings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id   TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  check_id      TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  media_ext_id  INTEGER,
  file_ext_id   INTEGER NOT NULL,
  title         TEXT NOT NULL,
  location      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  path          TEXT,
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL,
  resolved_at   TEXT,
  UNIQUE (instance_id, check_id, file_ext_id)
);
CREATE INDEX IF NOT EXISTS findings_open ON findings(resolved_at, severity);

CREATE INDEX IF NOT EXISTS files_media ON files(instance_id, media_ext_id);
`);

// Migration: older databases lack media.original_language.
const cols = db.prepare("PRAGMA table_info(media)").all().map((c) => String(c.name));
if (!cols.includes("original_language")) db.exec("ALTER TABLE media ADD COLUMN original_language TEXT");
// Sonarr titleSlug / Radarr tmdbId: what the arr web UI puts in its title URL.
if (!cols.includes("link_slug")) db.exec("ALTER TABLE media ADD COLUMN link_slug TEXT");
if (!cols.includes("quality_profile_id")) db.exec("ALTER TABLE media ADD COLUMN quality_profile_id INTEGER");

db.exec(`CREATE TABLE IF NOT EXISTS quality_profiles (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  profile_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (instance_id, profile_id)
);
CREATE TABLE IF NOT EXISTS language_profiles (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  profile_id INTEGER NOT NULL,
  language TEXT NOT NULL,
  PRIMARY KEY (instance_id, profile_id)
);`);

// Migration: findings and rule_settings once allowed only critical/high/medium. SQLite cannot alter a CHECK, so rebuild.
for (const table of ["findings", "rule_settings"]) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (row && !String(row.sql).includes("'low'")) {
    db.exec("PRAGMA foreign_keys = OFF; BEGIN");
    try {
      db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old`);
      db.exec(String(row.sql).replace("'medium')", "'medium','low')"));
      db.exec(`INSERT INTO ${table} SELECT * FROM ${table}_old; DROP TABLE ${table}_old`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
}
db.exec("CREATE INDEX IF NOT EXISTS findings_open ON findings(resolved_at, severity)");

// Migration: instances once allowed only sonarr/radarr/bazarr and had no username. SQLite cannot alter a CHECK, so rebuild
// the table the way the SQLite docs describe (foreign keys off, new table, copy, drop, rename). The file is copied first
// because this table holds the API keys.
const instanceSql = String((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'instances'").get() as { sql: string }).sql);
if (!instanceSql.includes("qbittorrent")) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  copyFileSync(path, `${path}.before-qbittorrent`);
  db.exec("PRAGMA foreign_keys = OFF");
  const hasUsername = instanceSql.includes("username");
  db.exec(`BEGIN;
    CREATE TABLE instances_new (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('sonarr','radarr','bazarr','qbittorrent')),
      name TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', api_key TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO instances_new (id, kind, name, url, api_key, username, enabled, created_at)
      SELECT id, kind, name, url, api_key, ${hasUsername ? "username" : "''"}, enabled, created_at FROM instances;
    DROP TABLE instances;
    ALTER TABLE instances_new RENAME TO instances;
    COMMIT;`);
  db.exec("PRAGMA foreign_keys = ON");
}

// Migration: rTorrent joined as a torrent client, which widens the kind CHECK. Same rebuild, with its own backup.
if (!String((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'instances'").get() as { sql: string }).sql).includes("rtorrent")) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  copyFileSync(path, `${path}.before-rtorrent`);
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`BEGIN;
    CREATE TABLE instances_new (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('sonarr','radarr','bazarr','qbittorrent','rtorrent')),
      name TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', api_key TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO instances_new (id, kind, name, url, api_key, username, enabled, created_at)
      SELECT id, kind, name, url, api_key, username, enabled, created_at FROM instances;
    DROP TABLE instances;
    ALTER TABLE instances_new RENAME TO instances;
    COMMIT;`);
  db.exec("PRAGMA foreign_keys = ON");
}

// Things a person asked librarrian to replace or search for, so their progress can be followed in the arr's queue and history.
db.exec(`CREATE TABLE IF NOT EXISTS replacements (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT NOT NULL,
  fix_id      TEXT NOT NULL,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  location    TEXT NOT NULL,
  label       TEXT NOT NULL,
  subject     INTEGER NOT NULL          -- episode id (Sonarr) or movie id (Radarr)
);
CREATE INDEX IF NOT EXISTS replacements_started ON replacements (started_at);`);

// Whether a library file is seeded, worked out by the hardlink check. In-place edits of a file are only safe when
// no torrent shares its bytes. 'none' means no torrent has a file of that size; 'unknown' means it could not be told.
db.exec(`CREATE TABLE IF NOT EXISTS seed_state (
  instance_id  TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  subject      INTEGER NOT NULL,        -- the library file's id in the arr
  state        TEXT NOT NULL CHECK (state IN ('linked','copy','none','unknown')),
  torrent_name TEXT,
  at           TEXT NOT NULL,
  PRIMARY KEY (instance_id, subject)
);`);

// Files moved to the trash by the orphan fix. Nothing is deleted; Restore moves a file back.
db.exec(`CREATE TABLE IF NOT EXISTS trash_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT NOT NULL,
  instance_id   TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  location      TEXT NOT NULL,
  original_path TEXT NOT NULL,
  trash_path    TEXT NOT NULL,
  size          INTEGER,
  restored_at   TEXT
);`);

// Every default-audio flag change, with the flags before and after, so a change can be put back.
db.exec(`CREATE TABLE IF NOT EXISTS flag_changes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  before      TEXT NOT NULL,   -- JSON: [{track, default}] for the audio tracks
  after       TEXT NOT NULL
);`);

// Where the torrent copy of a library file lives, found by the hardlink check. The fix reads this so it never has to guess.
db.exec(`CREATE TABLE IF NOT EXISTS link_pairs (
  instance_id  TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  subject      INTEGER NOT NULL,        -- the library file's id in the arr
  torrent_path TEXT NOT NULL,           -- as qBittorrent sees it, already mapped to a local path
  torrent_name TEXT NOT NULL,
  size         INTEGER NOT NULL,
  PRIMARY KEY (instance_id, subject)
);`);

// A title a person has said to leave alone for one rule, e.g. a film the arr has the wrong original language for.
// It hides current findings and any new ones for the same rule, instance and title. Deleting the row restores them.
// Sampled numbers that awards read: torrent totals, disk use and peak memory. Peaks only ever rise.
db.exec(`CREATE TABLE IF NOT EXISTS metrics (
  key   TEXT PRIMARY KEY,
  value REAL NOT NULL,
  at    TEXT NOT NULL
)`);

// Permanent record of awards: a tier is logged once, the first time it is seen earned, and never removed.
db.exec(`CREATE TABLE IF NOT EXISTS award_log (
  ladder_id TEXT NOT NULL,
  tier      INTEGER NOT NULL,
  name      TEXT NOT NULL,
  detail    TEXT NOT NULL,
  points    INTEGER NOT NULL,
  earned_at TEXT NOT NULL,
  PRIMARY KEY (ladder_id, tier)
)`);

db.exec(`CREATE TABLE IF NOT EXISTS ignores (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  check_id    TEXT NOT NULL,
  location    TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  UNIQUE (instance_id, check_id, location)
);`);
