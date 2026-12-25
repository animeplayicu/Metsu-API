import { replaceJson } from "./atomic-json.js";
/**
 * Persistent Episode Views Counter for Metsu-API (VPS SQLite + JSON fallback)
 * - Stores views in Metsu-API/data/views.db (node:sqlite)
 * - Lazy zero-loss auto-migration from hitscounter.dev on first hit for an episode
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "../data");
const DB_PATH = path.join(DATA_DIR, "views.db");
const JSON_PATH = path.join(DATA_DIR, "views.json");

let db = null;
let jsonCache = null;
const inflightMigration = new Map();

async function initStore() {
  if (db || jsonCache) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {}

  try {
    const sqlite = await import("node:sqlite");
    db = new sqlite.DatabaseSync(DB_PATH);
    db.exec(`
      CREATE TABLE IF NOT EXISTS episode_views (
        anime_id TEXT NOT NULL,
        ep_num INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        migrated_from_hitscounter INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (anime_id, ep_num)
      );
    `);
    return;
  } catch {
    db = null;
  }

  // Fallback: JSON file store if node:sqlite is unavailable
  try {
    if (fs.existsSync(JSON_PATH)) {
      jsonCache = JSON.parse(fs.readFileSync(JSON_PATH, "utf8")) || {};
    } else {
      jsonCache = {};
    }
  } catch {
    jsonCache = {};
  }
}

function readRow(animeId, epNum) {
  if (db) {
    const stmt = db.prepare("SELECT count FROM episode_views WHERE anime_id = ? AND ep_num = ?");
    const row = stmt.get(String(animeId), Number(epNum));
    return row ? Number(row.count) || 0 : null;
  }
  const key = `${animeId}:${epNum}`;
  return Object.prototype.hasOwnProperty.call(jsonCache, key) ? Number(jsonCache[key]) || 0 : null;
}

function writeRow(animeId, epNum, count, migrated = 0) {
  const safeCount = Math.max(0, Number(count) || 0);
  if (db) {
    const stmt = db.prepare(`
      INSERT INTO episode_views (anime_id, ep_num, count, migrated_from_hitscounter, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(anime_id, ep_num) DO UPDATE SET
        count = episode_views.count + excluded.count,
        migrated_from_hitscounter = 1,
        updated_at = excluded.updated_at
      WHERE episode_views.migrated_from_hitscounter = -1
    `);
    stmt.run(String(animeId), Number(epNum), safeCount, migrated ? 1 : 0, Date.now());
    return safeCount;
  }
  const key = animeId + ":" + epNum;
  jsonCache[key] = safeCount + (Number(jsonCache[key]) || 0);
  delete jsonCache["pending:" + key];
  try {
    replaceJson(JSON_PATH, JSON.stringify(jsonCache));
  } catch {}
  return safeCount;
}

function incrementRow(animeId, epNum) {
  if (db) {
    const stmt = db.prepare(`
      INSERT INTO episode_views (anime_id, ep_num, count, migrated_from_hitscounter, updated_at)
      VALUES (?, ?, 1, -1, ?)
      ON CONFLICT(anime_id, ep_num) DO UPDATE SET
        count = episode_views.count + 1,
        updated_at = excluded.updated_at
      RETURNING count
    `);
    const row = stmt.get(String(animeId), Number(epNum), Date.now());
    return Number(row?.count) || 1;
  }
  const key = `${animeId}:${epNum}`;
  const next = (Number(jsonCache[key]) || 0) + 1;
  if (!(key in jsonCache)) jsonCache["pending:" + key] = true;
  jsonCache[key] = next;
  try {
    replaceJson(JSON_PATH, JSON.stringify(jsonCache));
  } catch {}
  return next;
}

async function fetchLegacyHitsCounter(animeId, epNum) {
  const watchUrlSite = `animetsu.site/watch?id=${animeId}&ep=${epNum}`;
  try {
    const res = await fetch(
      `https://hitscounter.dev/api/hit?output=json&nocount=1&url=${encodeURIComponent(watchUrlSite)}`,
      { signal: AbortSignal.timeout(3000) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const count = Number(data?.total_hits);
    return data?.total_hits != null && data.total_hits !== "" && Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

let retryLegacyAt = 0;
async function ensureMigrated(animeId, epNum) {
  await initStore();
  const existing = readRow(animeId, epNum);
  if (existing !== null) {
    const pending = db
      ? db.prepare("SELECT migrated_from_hitscounter AS flag FROM episode_views WHERE anime_id=? AND ep_num=?").get(String(animeId), epNum)?.flag === -1
      : jsonCache["pending:" + animeId + ":" + epNum];
    if (!pending) return existing;
  }
  if (Date.now() < retryLegacyAt) return existing;

  const key = `${animeId}:${epNum}`;
  if (inflightMigration.has(key)) {
    return inflightMigration.get(key);
  }

  const p = (async () => {
    const legacyCount = await fetchLegacyHitsCounter(animeId, epNum);
    if (legacyCount === null) {
      retryLegacyAt = Date.now() + 30000;
      return existing;
    }
    writeRow(animeId, epNum, legacyCount, 1);
    return legacyCount;
  })();

  inflightMigration.set(key, p);
  try {
    return await p;
  } finally {
    inflightMigration.delete(key);
  }
}

/**
 * Get or increment episode view count.
 * @param {string|number} animeId
 * @param {string|number} epNum
 * @param {boolean} shouldIncrement - true for POST, false for GET
 */
export async function handleEpisodeViews(animeId, epNum = 1, shouldIncrement = false) {
  const id = String(animeId || "").trim();
  const ep = Math.max(1, Number(epNum) || 1);
  if (!id) return { count: 0 };

  await ensureMigrated(id, ep);

  if (shouldIncrement) {
    const count = incrementRow(id, ep);
    return { count };
  }

  const count = readRow(id, ep) ?? 0;
  return { count };
}

/**
 * Batch-read all stored episode views for an animeId from SQLite / JSON store.
 * Returns a Map<number, number> of epNum -> count.
 */
export async function getAnimeViewsMap(animeId) {
  const id = String(animeId || "").trim();
  const map = new Map();
  if (!id) return map;

  await initStore();
  if (db) {
    try {
      const stmt = db.prepare("SELECT ep_num, count FROM episode_views WHERE anime_id = ?");
      const rows = stmt.all(id);
      for (const r of rows) {
        map.set(Number(r.ep_num), Number(r.count) || 0);
      }
    } catch {}
    return map;
  }

  const prefix = `${id}:`;
  for (const [k, v] of Object.entries(jsonCache || {})) {
    if (k.startsWith(prefix)) {
      const epNum = Number(k.slice(prefix.length));
      if (Number.isFinite(epNum)) map.set(epNum, Number(v) || 0);
    }
  }
  return map;
}
