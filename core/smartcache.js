// Reads process.env safely — process may be undefined/limited on edge runtimes.
function readEnv(name) {
  try {
    return typeof process !== "undefined" ? process.env?.[name] : undefined;
  } catch { return undefined; }
}

function envBool(name, fallback) {
  const raw = readEnv(name);
  if (raw === undefined || raw === "") return fallback;
  return ["true", "1", "yes", "on"].includes(String(raw).toLowerCase());
}

function envInt(name, fallback) {
  const raw = readEnv(name);
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
}

// RAM caching works without Redis. Disk and Redis are optional.
export const _CACHE_ENABLED = envBool("CACHE_ENABLED", false);

const IS_LOCAL_NODE = (() => {
  try {
    return (
      typeof process !== "undefined" &&
      typeof process.versions?.node === "string" &&
      !process.env.VERCEL &&
      envBool("DISK_CACHE_ENABLED", false)
    );
  } catch { return false; }
})();

const UPSTASH_REDIS_REST_URL = readEnv("UPSTASH_REDIS_REST_URL") ?? ""; //get it from upstash.com
const UPSTASH_REDIS_REST_TOKEN = readEnv("UPSTASH_REDIS_REST_TOKEN") ?? "";
const REDIS_ENABLED = Boolean(UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN);

// DEFAULT_REDIS_TTL is in seconds (default 900s / 15min) — used as the fallback expiry
// for Redis writes that don't carry their own computed ttl (see redisWrite below).
const REDIS_TTL_MS = envInt("DEFAULT_REDIS_TTL", 900) * 1000;

function encodeEntry(entry) {
  return JSON.stringify(entry, (_, value) => value === Infinity ? "__Infinity__" : value);
}

function decodeEntry(raw) {
  return JSON.parse(raw, (_, value) => value === "__Infinity__" ? Infinity : value);
}

async function redisCommand(command) {
  if (!REDIS_ENABLED || typeof fetch !== "function") return null;
  const res = await fetch(UPSTASH_REDIS_REST_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  }).catch(() => null);
  if (!res?.ok) return null;
  const json = await res.json().catch(() => null);
  return json?.result ?? null;
}

async function redisWrite(key, entry) {
  if (!REDIS_ENABLED) return;
  const value = encodeEntry(entry);
  const ttlMs = Number.isFinite(entry.ttl) && entry.ttl > 0 ? entry.ttl : REDIS_TTL_MS;
  await redisCommand(["SET", key, value, "PX", Math.ceil(ttlMs)]);
}

let diskRead  = () => null;
let diskWrite = () => {};
let diskDel   = () => {};

if (IS_LOCAL_NODE) {
  const { readFileSync, mkdirSync, existsSync } = await import("node:fs");
  const { writeFile, unlink, readdir, readFile }                   = await import("node:fs/promises");
  const { join, dirname }                        = await import("node:path");
  const { fileURLToPath }                        = await import("node:url");

  const __dir    = dirname(fileURLToPath(import.meta.url));
  const CACHE_DIR = join(__dir, ".cache");
  try { mkdirSync(CACHE_DIR, { recursive: true }); } catch {}

  const { createHash } = await import("node:crypto");
  const keyToPath = key => join(CACHE_DIR, createHash("sha256").update(key).digest("hex") + ".json");
  let nextCleanup = 0;
  let cursor = 0;
  async function cleanExpired() {
    if (Date.now() < nextCleanup) return;
    nextCleanup = Date.now() + 300000;
    const files = (await readdir(CACHE_DIR)).filter(name => name.endsWith(".json"));
    for (const name of files.slice(cursor, cursor + 50)) {
      const file = join(CACHE_DIR, name);
      try {
        const entry = decodeEntry(await readFile(file, "utf8"));
        if (entry?.expiresAt < Date.now()) await unlink(file);
      } catch {}
    }
    cursor = cursor + 50 >= files.length ? 0 : cursor + 50;
  }

  diskRead = (key) => {
    try {
      const p = keyToPath(key);
      if (!existsSync(p)) return null;
      return decodeEntry(readFileSync(p, "utf8"));
    } catch { return null; }
  };

  diskWrite = (key, entry) => {
    cleanExpired().catch(() => {});
    writeFile(keyToPath(key), encodeEntry(entry)).catch(() => {});
  };

  diskDel = (key) => {
    unlink(keyToPath(key)).catch(() => {});
  };
}

// Budget serialized payload size at insertion, not total V8 heap or process RSS.
const maxEntries = Math.max(1, Math.floor(envInt("CACHE_MAX_ENTRIES", 800)));
const maxBytes = Math.max(1, Math.floor(envInt("CACHE_MAX_MEMORY_MB", 128) * 1024 * 1024));
const mem = new Map();
let usedBytes = 0;
let nextSweep = 0;

export function memoryCacheStats() {
  return { entries: mem.size, usedBytes, maxEntries, maxBytes };
}

function forget(key) {
  const record = mem.get(key);
  if (!record) return;
  usedBytes -= record.bytes;
  mem.delete(key);
}

function sweep(now) {
  for (const [key, record] of mem) {
    if (record.entry.expiresAt <= now) forget(key);
  }
  nextSweep = now + 60000;
}

function remember(key, entry) {
  forget(key);
  if (!isFresh(entry)) return;
  let bytes;
  try {
    const raw = JSON.stringify(entry);
    bytes = 128 + 2 * (String(key).length + raw.length);
  } catch { return; }
  if (bytes > maxBytes) return;
  const now = Date.now();
  if (now >= nextSweep) sweep(now);
  while (mem.size >= maxEntries || usedBytes + bytes > maxBytes) {
    forget(mem.keys().next().value);
  }
  mem.set(key, {entry, bytes});
  usedBytes += bytes;
}

export function get(key) {
  if (!_CACHE_ENABLED) return null;
  if (Date.now() >= nextSweep) sweep(Date.now());
  const record = mem.get(key);
  if (record) {
    if (!isFresh(record.entry)) {
      forget(key);
      return null;
    }
    mem.delete(key);
    mem.set(key, record);
    return record.entry;
  }
  const entry = diskRead(key);
  if (!isFresh(entry)) return null;
  remember(key, entry);
  return entry;
}

export async function getAsync(key) {
  if (!_CACHE_ENABLED) return null;
  let e = get(key);
  if (e) return e;

  const raw = await redisCommand(["GET", key]);
  if (!raw) return null;

  try {
    e = typeof raw === "string" ? decodeEntry(raw) : raw;
    if (!isFresh(e)) {
      await delAsync(key);
      return null;
    }
    remember(key, e);
    diskWrite(key, e);
    return e;
  } catch {
    return null;
  }
}

function setLocal(key, data, ttlMs, refreshAfterMs) {
  const now   = Date.now();
  const entry = {
    data,
    cachedAt:     now,
    ttl:          ttlMs,
    refreshAfter: refreshAfterMs ?? ttlMs,
    expiresAt:    now + ttlMs,
  };
  remember(key, entry);
  diskWrite(key, entry);
  return entry;
}

export function set(key, data, ttlMs, refreshAfterMs) {
  if (!_CACHE_ENABLED) return { data, cachedAt: Date.now(), ttl: ttlMs, refreshAfter: refreshAfterMs ?? ttlMs, expiresAt: Date.now() + ttlMs };
  const entry = setLocal(key, data, ttlMs, refreshAfterMs);
  redisWrite(key, entry).catch(() => {});
  return entry;
}

export async function setAsync(key, data, ttlMs, refreshAfterMs) {
  if (!_CACHE_ENABLED) return { data, cachedAt: Date.now(), ttl: ttlMs, refreshAfter: refreshAfterMs ?? ttlMs, expiresAt: Date.now() + ttlMs };
  const entry = setLocal(key, data, ttlMs, refreshAfterMs);
  await redisWrite(key, entry);
  return entry;
}

export function isFresh(entry) {
  return entry !== null && entry !== undefined && Date.now() < entry.expiresAt;
}

export function needsRefresh(entry) {
  return !entry || Date.now() - entry.cachedAt > entry.refreshAfter;
}

function delLocal(key) {
  forget(key);
  diskDel(key);
}

export function del(key) {
  delLocal(key);
  redisCommand(["DEL", key]).catch(() => {});
}

export async function delAsync(key) {
  delLocal(key);
  await redisCommand(["DEL", key]);
}

export function delByPrefix(prefix) {
  for (const k of [...mem.keys()]) {
    if (k.startsWith(prefix)) forget(k);
  }
}

export async function delByPrefixAsync(prefix) {
  delByPrefix(prefix);
  const keys = await redisCommand(["KEYS", `${prefix}*`]);
  if (Array.isArray(keys) && keys.length) {
    await redisCommand(["DEL", ...keys]);
  }
}

const MIN  = 60_000;
const HOUR = 60 * MIN;
const DAY  = 24 * HOUR;

export function episodeTTL(status) {
  switch (status) {
    case "FINISHED":         return [7 * DAY,   Infinity];
    case "RELEASING":        return [2 * HOUR,  15 * MIN];
    case "HIATUS":           return [6 * HOUR,  60 * MIN];
    case "NOT_YET_RELEASED": return [30 * MIN,  15 * MIN];
    default:                 return [HOUR,       15 * MIN];
  }
}

export function mapTTL(status) {
  return status === "FINISHED" ? 30 * DAY : 12 * HOUR;
}

export const WATCH_TTL         = 3 * HOUR;
export const SHOW_IDENTITY_TTL = 24 * HOUR;
export const THIRTY_DAYS       = 30 * DAY;
