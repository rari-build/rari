import type { CacheHandler } from 'rari'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'

const database = new DatabaseSync(process.env.CACHE_DATABASE ?? 'cache.db')
database.exec(`
  PRAGMA busy_timeout = 1000;
  CREATE TABLE IF NOT EXISTS entries (
    key TEXT PRIMARY KEY,
    value BLOB NOT NULL,
    tags TEXT NOT NULL,
    stored_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS entries_by_expiry ON entries (expires_at);
  CREATE TABLE IF NOT EXISTS revalidations (tag TEXT PRIMARY KEY, at INTEGER NOT NULL);
`)

const readEntry = database.prepare('SELECT value, tags, stored_at FROM entries WHERE key = ?')
const writeEntry = database.prepare('INSERT OR REPLACE INTO entries VALUES (?, ?, ?, ?, ?)')
const deleteEntry = database.prepare('DELETE FROM entries WHERE key = ?')
const deleteExpired = database.prepare('DELETE FROM entries WHERE expires_at <= ?')
const writeRevalidations = database.prepare(`
  INSERT INTO revalidations SELECT value, ? FROM json_each(?) WHERE true
  ON CONFLICT (tag) DO UPDATE SET at = max(at, excluded.at)
`)
const readRevalidations = database.prepare(`
  SELECT max(at) AS at FROM revalidations WHERE tag IN (SELECT value FROM json_each(?))
`)

function parseTags(json: unknown): string[] {
  const tags: unknown = JSON.parse(String(json))
  return Array.isArray(tags) ? tags.map(String) : []
}

const handler: CacheHandler = {
  get(key) {
    const row = readEntry.get(key)
    if (!(row?.value instanceof Uint8Array)) return undefined
    return {
      value: row.value,
      tags: parseTags(row.tags),
      storedAt: Number(row.stored_at),
    }
  },

  set(key, { value, tags, storedAt, expiresAt }) {
    deleteExpired.run(Date.now())
    writeEntry.run(key, value, JSON.stringify(tags), storedAt, expiresAt)
  },

  delete(key) {
    deleteEntry.run(key)
  },

  revalidateTags(tags, at) {
    writeRevalidations.run(at, JSON.stringify(tags))
  },

  lastRevalidated(tags) {
    return Number(readRevalidations.get(JSON.stringify(tags))?.at ?? 0)
  },
}

export default handler
