import { publishRecent, recentRows, singleFlight } from "./episode-store.js";

async function json(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3500), headers: { Accept: "application/json" } });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
const base = "https://ani.pm/api/partner/v1/";
export async function partner(path) {
  return (await json(base + path))?.data;
}

export function partnerMedia(id) {
  return singleFlight("series:" + id, async () => {
    const s = await partner("series/" + id);
    if (Number(s?.anilistId) !== id || !s.title) return null;
    const status = String(s.status || "").toUpperCase().replaceAll(" ", "_");
    return {
      id, idMal: s.malId, title: { english: s.title, native: s.nativeTitle },
      status: status === "FINISHED_AIRING" ? "FINISHED" :
        ["AIRING", "ONGOING", "CURRENTLY_AIRING"].includes(status) ? "RELEASING" : status,
      seasonYear: s.year, season: s.season, format: s.format?.toUpperCase(),
      genres: s.genres, description: s.synopsis, duration: s.durationMinutes,
      coverImage: { large: s.poster }, bannerImage: s.banner, isAdult: s.adult,
      episodes: Number(s.episodes?.total) || null,
      episodeList: Array.isArray(s.episodeList) ? s.episodeList : []
    };
  });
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
      anilistId: Number(s.anilistId), epNum: Number(s.episode ?? s.epNumber),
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
  if (end >= feed.length && moreRecent() && Date.now() >= retryPageAt) {
    await singleFlight("recent-history", async () => {
      for (let steps = 0; steps < 25 && end >= feed.length && moreRecent() && Date.now() >= retryPageAt; steps++) {
        const page = nextPage;
        const data = await json(base + "recent?page=" + page + "&limit=100");
        if (nextPage !== page) break;
        if (!Array.isArray(data?.data)) {
          retryPageAt = Date.now() + 30000;
          break;
        }
        publishRecent(mergeRecent(data.data, []), true);
        feed = recentRows();
        nextPage = data.hasMore && page < 25 ? page + 1 : 0;
        if (!data.data.length) break;
      }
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
    nextCheck = Date.now() + (rows.length ? 300000 : 15000);
    return feed;
  });
}
