import { get, set, isFresh } from "./smartcache.js";

// A short rolling feed keeps page ordering stable between requests.
let recent = [];
let versions = new Map();
let sequence = Date.now();

export function revision(id) {
  return versions.get(id) || 0;
}
export function readEpisodes(id) {
  const entry = get("og:episodes:v8:" + id);
  if (!entry) return null;
  return { episodes: entry.data.episodes,
    complete: entry.data.complete,
    expiresAt: entry.data.version === revision(id) ? entry.data.expiresAt : 0 };
}
export function saveEpisodes(id, episodes, ttl, version, expiresAt = Date.now() + ttl * 1000, complete = false) {
  if (episodes.length && ttl > 0 && version === revision(id)) {
    set("og:episodes:v8:" + id, { episodes, expiresAt, version, complete }, ttl * 1000);
  }
}
export function publishRecent(rows, history = false) {
  const key = r => r.anilistId + ":" + r.epNum;
  const merged = new Map(recent.map(r => [key(r), r]));
  const changed = new Set();
  for (const item of rows) {
    const old = merged.get(key(item));
    if (history && old) continue;
    const row = { ...item };
    if (old) {
      for (const field of Object.keys(old)) {
        if (field === "sub" || field === "dub") row[field] ??= old[field];
        else row[field] ||= old[field];
      }
      row.airedAt = Math.max(old.airedAt, item.airedAt);
    }
    if (!old || old.sub !== row.sub || old.dub !== row.dub || old.still !== row.still) {
      changed.add(row.anilistId);
    }
    merged.set(key(item), row);
  }
  recent = [...merged.values()].sort((a,b) =>
    b.airedAt - a.airedAt || b.anilistId - a.anilistId || b.epNum - a.epNum).slice(0, 2500);
  for (const id of changed) versions.set(id, ++sequence);
  const active = new Set(recent.map(row => row.anilistId));
  for (const id of versions.keys()) if (!active.has(id)) versions.delete(id);
  return true;
}
export function recentRows() { return recent; }
export function recentFor(id) { return recent.filter(r => r.anilistId === id); }

const pending = new Map();
export function singleFlight(key, load) {
  if (!pending.has(key)) pending.set(key, Promise.resolve().then(load).finally(() => pending.delete(key)));
  return pending.get(key);
}

export function readCard(id) {
  const entry = get("og:card:" + id);
  if (isFresh(entry) && entry.data.version === revision(id)) return entry.data.card;
}
export function saveCard(card) {
  if (!card?.anilist_id || !card.img) return;
  const id = card.anilist_id;
  set("og:card:" + id, { card, version: revision(id) }, card.status === "FINISHED" ? 2592000000 : 3600000);
}
