import { publishRecent, recentRows, revision, singleFlight } from "./episode-store.js";
import { get, set } from "./smartcache.js";

async function json(url, timeout = 3500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { Accept: "application/json" } });
    if (!r.ok) { await r.body?.cancel(); return null; }
    return await r.json();
  } catch { return null; }
}
const base = "https://ani.pm/api/partner/v1/";
export async function partner(path) {
  return (await json(base + path))?.data;
}

const knownStatuses = new Set(["FINISHED", "RELEASING", "CANCELLED", "NOT_YET_RELEASED", "HIATUS"]);
function mapTitle(id, s) {
    if (Number(s?.anilistId) !== id || typeof s.title !== "string" || !s.title.trim()) return null;
    const status = String(s.status || "").trim().toUpperCase().replaceAll(" ", "_");
    return {
      id, idMal: s.malId, title: { english: s.title, native: s.nativeTitle },
      status: status === "FINISHED_AIRING" ? "FINISHED" :
        ["AIRING", "ONGOING", "CURRENTLY_AIRING"].includes(status) ? "RELEASING" : status,
      seasonYear: s.year, season: s.season, format: typeof s.format === "string" ? s.format.toUpperCase() : undefined,
      genres: s.genres, description: s.synopsis, duration: s.durationMinutes,
      coverImage: { large: s.poster }, bannerImage: s.banner, isAdult: s.adult,
      episodes: Number(s.episodes?.total) || null
    };
}

export function partnerTitle(id) {
  const key = "pm:title:" + id + ":" + revision(id);
  return singleFlight(key, async () => {
    const hit = get(key);
    if (hit) return hit.data;
    const title = mapTitle(id, (await json(base + "titles/" + id, 3000))?.data);
    if (!knownStatuses.has(title?.status)) return null;
    set(key, title, 900000);
    return title;
  });
}

export function cachedPartnerSeries(id) {
  return get("pm:series:" + id + ":" + revision(id))?.data;
}

export function partnerMedia(id) {
  const suffix = id + ":" + revision(id);
  const key = "pm:series:" + suffix;
  return singleFlight(key, async () => {
    const hit = get(key);
    if (hit) return hit.data;
    const titleKey = "pm:title:" + suffix;
    let title = get(titleKey)?.data;
    let episodeList;
    if (title) {
      const res = await json(base + "titles/" + id + "/episodes", 3000);
      if (Number(res?.title?.anilistId) === id && Array.isArray(res.data) &&
          res.data.length && Number(res.total) === res.data.length &&
          res.data.every(e => Number(e?.number) > 0 && e.available)) episodeList = res.data;
    }
    if (!episodeList) {
      const series = await partner("series/" + id);
      title = mapTitle(id, series);
      if (!title) return null;
      episodeList = Array.isArray(series.episodeList) ? series.episodeList.filter(e => Number(e?.number) > 0) : [];
      if (knownStatuses.has(title.status)) {
        set(titleKey, title, 900000);
      }
    }
    const data = { ...title, episodeList };
    if (episodeList.length) set(key, data, 15000);
    return data;
  });
}

// Match by the echoed query, never by the order of the returned rows.
export async function partnerLookup(kind, ids) {
  if (kind !== "mal" && kind !== "anilist") throw new TypeError("Invalid lookup type");
  const keys = [...new Set(ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a,b) => a-b);
  const result = new Map();
  for (let offset = 0; offset < keys.length; offset += 50) {
    const batch = keys.slice(offset,offset+50);
    const path = "lookup?" + kind + "=" + batch.join(",");
    const key = "pm:" + path;
    const matches = await singleFlight(key, async () => {
      const cached = get(key);
      if (cached) return cached.data;
      const rows = (await json(base + path, 1800))?.data;
      if (!Array.isArray(rows)) return [];
      const valid = new Map();
      for (const row of rows) {
        const query = Number(row?.query?.[kind]);
        const aid = Number(row?.anilistId), mal = Number(row?.malId);
        if (row?.available !== true || !batch.includes(query) ||
            !Number.isSafeInteger(aid) || aid < 1 ||
            (kind === "mal" ? mal : aid) !== query) continue;
        if (valid.has(query)) { valid.set(query, null); continue; }
        valid.set(query, { anilistId:aid, malId:Number.isSafeInteger(mal) && mal>0 ? mal : null,
          title:typeof row.title === "string" ? row.title : "" });
      }
      const pairs = [...valid].filter(([,value]) => value);
      if (pairs.length) set(key, pairs, 3600000);
      return pairs;
    });
    for (const [id, row] of matches) result.set(id, row);
  }
  return result;
}

export function mergeRecent(pm, re, now = Date.now()) {
  const rows = new Map();
  const blocked = new Set();
  function add(row, adult) {
    const { anilistId: id, epNum: n, airedAt } = row;
    if (adult) blocked.add(id);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(n) || n < 1 ||
        !(airedAt > 0 && airedAt <= now) || !(row.sub || row.dub)) return;
    const key = id + ":" + n;
    const old = rows.get(key);
    if (old) {
      row.airedAt = Math.max(old.airedAt, airedAt);
      for (const k of Object.keys(old)) row[k] ||= old[k];
    }
    rows.set(key, row);
  }
  for (const s of pm) {
    if (!s || s.archiveRecovered || s.suppressEpisodeAnnouncement) continue;
    add({
      anilistId: Number(s.anilistId), malId: Number(s.malId) || null, epNum: Number(s.episode ?? s.epNumber),
      epTitle: s.episodeTitle || s.epTitle, airedAt: Date.parse(s.addedAt || s.aired),
      fallbackTitle: s.title, fallbackCover: s.poster?.startsWith("/") ? "https://anipm.pk" + s.poster : s.poster,
      sub: !!s.sub, dub: !!s.dub
    }, s.adult);
  }
  for (const s of re) {
    const ep = s?.episode;
    if (!ep || ep.playable === false) continue;
    const n = Number(ep.episode_number);
    add({
      anilistId: Number(s.anilist_id), epNum: n, epTitle: ep.title,
      airedAt: Date.parse(ep.aired || s.aired_at), still: ep.thumbnail,
      malId: s.mal_id, status: s.status, format: s.format, year: s.season_year,
      fallbackCover: s.cover_image?.extra_large || s.cover_image?.large,
      fallbackTitle: s.title?.english || s.title?.romaji,
      sub: ep.subbed ?? (Number(s.subbed) >= n || ep.playable === true),
      dub: ep.dubbed ?? Number(s.dubbed) >= n
    }, s.is_adult || s.adult);
  }
  return [...rows.values()].filter(r => !blocked.has(r.anilistId))
    .sort((a,b) => b.airedAt - a.airedAt || b.anilistId - a.anilistId || b.epNum - a.epNum);
}

let feed, nextCheck = 0, nextPage = 0, retryPageAt = 0, initialized = false;

export function moreRecent() {
  return !!nextPage && feed?.length < 2500;
}

export async function recentPage(end) {
  await syncRecent();
  // Share one upstream page, then re-check each caller's own requested range.
  while (end >= feed.length && moreRecent() && Date.now() >= retryPageAt) {
    const page = nextPage;
    await singleFlight("recent-history:" + page, async () => {
      const data = await json(base + "recent?page=" + page + "&limit=100");
      if (!Array.isArray(data?.data) || (!data.data.length && data.hasMore)) {
        retryPageAt = Date.now() + 30000;
        return;
      }
      publishRecent(mergeRecent(data.data, []), true);
      feed = recentRows();
      nextPage = data.hasMore && page < 25 ? page + 1 : 0;
    });
  }
  return feed;
}
export function recentTtl() {
  return Math.max(0, Math.ceil((nextCheck - Date.now()) / 1000));
}
export function syncRecent(force = false) {
  if (!force && feed && Date.now() < nextCheck) return feed;
  return singleFlight("recent", async () => {
    feed ??= recentRows();
    const [first, home] = await Promise.all([
      json(base + "recent?page=1&limit=100"), json("https://reanime.cz/api/v1/home")
    ]);
    const items = Array.isArray(first?.data) ? [...first.data] : [];
    if (items.length && !initialized) {
      nextPage = first.hasMore ? 2 : 0;
      initialized = true;
    }
    if (!items.length) {
      const legacy = await json("https://anipm.pk/api/anime/latest-episodes?page=1&limit=100");
      if (Array.isArray(legacy?.items)) items.push(...legacy.items);
    }
    const rows = mergeRecent(items, Array.isArray(home?.latest_aired) ? home.latest_aired : []);
    if (rows.length) {
      feed = publishRecent(rows) ? recentRows() : rows;
      if (!feed.length) feed = rows;
    }
    nextCheck = Date.now() + (rows.length ? 120000 : 15000);
    return feed;
  });
}
