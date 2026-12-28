import { combinedSearch } from "./combined-search.js";
import { canSearchAniPM } from "./anipm-search.js";
import { scheduledTimes } from "./animeschedule.js";
import { readEpisodes, revision, saveCard, readCard, singleFlight } from "./episode-store.js";
import { recentPage, moreRecent, partnerMedia, partner, partnerLookup } from "./episode-sync.js";
/**
 * OG Animetsu Catalog, Discovery & Metadata Engine for Metsu-API
 * - Infinite Recent: AniPM + ReAnime + Batch AniList GraphQL
 * - Home & Rails: Single batched AniList GraphQL query (trending, seasonal, popular, top, upcoming)
 * - Info: Full AniList metadata + clean franchise seasons + banner fallback
 * - Search, Schedule, Random & Filter Enums
 * - Smart Caching: FINISHED = 30d, RELEASING = 1h (clamped to nextAiringEpisode), Recent = 5m
 */
import { getAsync, setAsync, isFresh } from "./smartcache.js";
import { getAnimeViewsMap } from "./views.js";
import { encodeOgId } from "./og-id.js";
import { resolveMalGroups } from "./mal-links.js";
import { fetchViaWarp } from "../proxy/_worker.js";
import { getOutboundProxyUrl } from "./wreq.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ANILIST_GQL = "https://graphql.anilist.co";

export const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60; // 2592000
export const ONE_HOUR_SEC = 60 * 60;              // 3600

export const FILTER_ENUMS = {
  genres: [
    "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror",
    "Mahou Shoujo", "Mecha", "Music", "Mystery", "Psychological", "Romance",
    "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller",
  ],
  formats: ["TV", "TV_SHORT", "MOVIE", "SPECIAL", "OVA", "ONA", "MUSIC"],
  statuses: ["RELEASING", "FINISHED", "NOT_YET_RELEASED", "CANCELLED", "HIATUS"],
  seasons: ["WINTER", "SPRING", "SUMMER", "FALL"],
  sorts: [
    "POPULARITY_DESC", "SCORE_DESC", "TRENDING_DESC", "UPDATED_AT_DESC",
    "START_DATE_DESC", "FAVOURITES_DESC", "TITLE_ROMAJI",
  ],
};

function currentAnimeSeason() {
  const now = new Date();
  const m = now.getUTCMonth() + 1;
  const year = now.getUTCFullYear();
  let season = "WINTER";
  if (m >= 4 && m <= 6) season = "SPRING";
  else if (m >= 7 && m <= 9) season = "SUMMER";
  else if (m >= 10 && m <= 12) season = "FALL";
  return { season, year };
}

let _alWebCreds = null;
async function getAniListWebCreds() {
  if (_alWebCreds && Date.now() - _alWebCreds.ts < 10 * 60_000) return _alWebCreds;
  const home = await fetch("https://anilist.co/", {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!home?.ok) return null;
  const html = await home.text();
  const token = html.match(/window\.al_token\s*=\s*"([^"]+)"/)?.[1];
  const rawCookies = typeof home.headers.getSetCookie === "function"
    ? home.headers.getSetCookie()
    : [home.headers.get("set-cookie")].filter(Boolean);
  const cookie = rawCookies.map((c) => String(c).split(";")[0]).join("; ");
  if (!token || !cookie) return null;
  _alWebCreds = { token, cookie, ts: Date.now() };
  return _alWebCreds;
}

let titleSearchRetryAt = 0;
let directCooldownUntil = 0;
async function queryAniList(query, variables = {}, timeoutMs = 6000, useWebFallback = true) {
  if (!useWebFallback && Date.now() < titleSearchRetryAt) throw new Error("AniList search cooldown");
  const payload = JSON.stringify({ query, variables });
  const hasWarp = Boolean(getOutboundProxyUrl());
  let res = null;
  if (!hasWarp || Date.now() >= directCooldownUntil) {
    res = await fetch(ANILIST_GQL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": UA,
      },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null);
    if (hasWarp && (res?.status === 403 || res?.status === 429)) {
      directCooldownUntil = Date.now() + (Number(res.headers.get("retry-after")) || 60) * 1000;
    }
  }

  if (!useWebFallback && res?.status === 429) {
    titleSearchRetryAt = Date.now() + (Number(res.headers.get("retry-after")) || 60) * 1000;
  }
  if (res?.ok) {
    const json = await res.json();
    if (!json.errors?.length || json.data) return json.data;
  }

  // Fallback via Cloudflare WARP when VPS IP hits 403/429/timeout
  if (hasWarp) {
    const warpRes = await fetchViaWarp(ANILIST_GQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: payload,
      signal: AbortSignal.timeout(Math.max(timeoutMs, 5000)),
    }).catch(() => null);
    if (warpRes?.ok) {
      const json = await warpRes.json().catch(() => null);
      if (json && (!json.errors?.length || json.data)) return json.data;
    }
  }

  // Fallback on 429 / error: AniList Web GraphQL (anilist.co/graphql)
  const creds = useWebFallback && await getAniListWebCreds();
  if (creds) {
    const webRes = await fetch("https://anilist.co/graphql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": UA,
        Referer: "https://anilist.co/home",
        "x-csrf-token": creds.token,
        schema: "default",
        Cookie: creds.cookie,
      },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null);
    if (webRes?.ok) {
      const json = await webRes.json();
      if (json.data) return json.data;
    }
  }

  throw new Error(`AniList HTTP ${res?.status || 502}`);
}

async function fetchJsonSafe(url, headers = {}, timeoutMs = 4500) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function normalizeCard(m) {
  if (!m) return null;
  const cover = m.coverImage?.extraLarge || m.coverImage?.large || m.coverImage?.medium || "";
  const banner = m.bannerImage || cover;
  const yr = m.seasonYear || m.startDate?.year || new Date().getUTCFullYear();
  const trailerId = typeof m.trailer === "string" ? m.trailer : (m.trailer?.id || "");
  const totalEps = m.episodes || (m.nextAiringEpisode?.episode ? Math.max(1, m.nextAiringEpisode.episode - 1) : 12);
  return {
    id: encodeOgId(m.id),
    anilist_id: m.id,
    mal_id: m.idMal || m.id,
    type: "anime",
    title: {
      english: m.title?.english || m.title?.romaji || "Untitled",
      romaji: m.title?.romaji || m.title?.english || "Untitled",
      native: m.title?.native || "",
    },
    status: m.status || "RELEASING",
    format: m.format || "TV",
    season: m.season || "FALL",
    seasonYear: yr,
    year: yr,
    episodes: totalEps,
    total_eps: totalEps,
    duration: m.duration || 24,
    averageScore: m.averageScore || 70,
    average_score: m.averageScore || 70,
    mean_score: m.averageScore || 70,
    score: m.averageScore ? Number((m.averageScore / 10).toFixed(1)) : 7.0,
    popularity: m.popularity || 0,
    genres: Array.isArray(m.genres) ? m.genres : [],
    cover_image: {
      extraLarge: cover,
      large: cover,
      medium: m.coverImage?.large || cover,
      small: m.coverImage?.large || m.coverImage?.medium || cover,
      color: m.coverImage?.color || null,
    },
    img: cover,
    poster: cover,
    banner: banner,
    banner_image: banner,
    trailer: trailerId,
    trailer_url: trailerId ? `https://www.youtube.com/watch?v=${trailerId}` : "",
    trailer_embed: trailerId ? `https://www.youtube-nocookie.com/embed/${trailerId}` : "",
    is_adult: false,
    nextAiringEpisode: m.nextAiringEpisode || null,
    next_airing_ep: m.nextAiringEpisode ? {
      airing_at: m.nextAiringEpisode.airingAt,
      time_until_airing: m.nextAiringEpisode.timeUntilAiring,
      ep_num: m.nextAiringEpisode.episode,
    } : null,
    description: String(m.description || "").replace(/<[^>]*>?/gm, ""),
  };
}

const CARD_FIELDS = `
  id
  idMal
  title { english romaji native }
  status
  format
  season
  seasonYear
  startDate { year }
  episodes
  duration
  averageScore
  popularity
  genres
  coverImage { extraLarge large medium color }
  bannerImage
  trailer { id }
  nextAiringEpisode { episode airingAt timeUntilAiring }
  description(asHtml: false)
`;

function jikanToCard(row) {
  if (!row?.mal_id) return null;
  const genres = Array.isArray(row.genres) ? row.genres.map(g => g.name).filter(Boolean) : [];
  if (genres.includes("Hentai") || row.rating === "Rx - Hentai") return null;
  const img = row.images?.jpg?.large_image_url || row.images?.jpg?.image_url || row.images?.webp?.large_image_url || "";
  const statusMap = { "Currently Airing": "RELEASING", "Finished Airing": "FINISHED", "Not yet aired": "NOT_YET_RELEASED" };
  const card = normalizeCard({
    id: Number(row.mal_id),
    idMal: Number(row.mal_id),
    type: "ANIME",
    title: { english: row.title_english || row.title || "", romaji: row.title || "", native: row.title_japanese || "" },
    status: statusMap[row.status] || String(row.status || "FINISHED").toUpperCase(),
    format: String(row.type || "TV").toUpperCase(),
    genres,
    season: row.season ? String(row.season).toUpperCase() : null,
    seasonYear: row.year || row.aired?.prop?.from?.year || null,
    episodes: row.episodes || null,
    averageScore: row.score ? Math.round(Number(row.score) * 10) : 0,
    description: row.synopsis || "",
    coverImage: { extraLarge: img, large: img, medium: img, color: null },
    bannerImage: img,
  });
  if (!card) return null;
  card.id = null;
  card.anilist_id = null;
  card.mal_id = Number(row.mal_id);
  return card;
}

function reanimeHomeCards(rows) {
  const cards = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.adult || row.is_adult || (Array.isArray(row.genres) && row.genres.includes("Hentai"))) continue;
    const image = row.cover_image;
    const cover = image?.extra_large || image?.large || image?.medium;
    const match = /^https:\/\/(?:s\d+\.)?anilist\.co\/file\/anilistcdn\/media\/anime\/cover\/(?:large|medium|small)\/[a-z]*(\d+)-/i.exec(cover);
    const id = Number(row.anilist_id ?? match?.[1]);
    if (!Number.isSafeInteger(id) || id <= 0 || id > 0xffffffff || cards.has(id) ||
        (match && Number(match[1]) !== id) || !(row.title?.english || row.title?.romaji)) continue;
    const card = normalizeCard({
      id, title: row.title, status: row.status, format: row.format, genres: row.genres,
      season: row.season, seasonYear: row.season_year, duration: row.duration,
      episodes: row.episodes, averageScore: row.average_score, description: row.description,
      coverImage: { extraLarge: cover, large: image?.large, color: image?.color },
      bannerImage: row.banner_image
    });
    card.mal_id = Number(row.mal_id) || null;
    card.clear_logo = row.clearart || null;
    cards.set(id, card);
  }
  return [...cards.values()];
}

async function backupHome() {
  const [airingRes, seasonalRes, moviesRes, reanimeFeed] = await Promise.all([
    fetchJsonSafe("https://api.jikan.moe/v4/top/anime?filter=airing&limit=25&sfw=true", {}, 5000).catch(() => null),
    fetchJsonSafe("https://api.jikan.moe/v4/seasons/now?limit=25&sfw=true", {}, 5000).catch(() => null),
    fetchJsonSafe("https://api.jikan.moe/v4/top/anime?type=movie&limit=25&sfw=true", {}, 5000).catch(() => null),
    fetchJsonSafe("https://reanime.cz/api/v1/home", {}, 3500).catch(() => null),
  ]);
  const [trending, seasonal, jikanMovies] = await resolveMalGroups(
    (airingRes?.data || []).map(jikanToCard).filter(Boolean),
    (seasonalRes?.data || []).map(jikanToCard).filter(Boolean),
    (moviesRes?.data || []).map(jikanToCard).filter(Boolean),
  );
  if (trending.length) {
    const pool = seasonal.length ? seasonal : trending;
    let movies = jikanMovies;
    if (!movies.length) {
      const reMovieRes = await fetchJsonSafe("https://reanime.cz/api/v1/search?format=MOVIE&limit=15", {}, 3500).catch(() => null);
      movies = reanimeHomeCards(reMovieRes?.results);
    }
    if (!movies.length) movies = reanimeHomeCards(reanimeFeed?.new_on_site).filter(card => card.format === "MOVIE");
    if (!movies.length) movies = pool.filter(card => card.format === "MOVIE");
    return {
      trending,
      seasonal: pool,
      popular: [...trending].sort((a, b) => (b.popularity || 0) - (a.popularity || 0)),
      top: [...pool].sort((a, b) => (b.average_score || 0) - (a.average_score || 0)),
      movies,
      upcoming: reanimeHomeCards(reanimeFeed?.upcoming),
    };
  }
  const reTrending = reanimeHomeCards(reanimeFeed?.trending);
  if (!reTrending.length) return null;
  const latest = reanimeHomeCards(reanimeFeed.latest_aired);
  return {
    trending: reTrending,
    seasonal: latest.length ? latest : reTrending,
    popular: reTrending,
    top: [...reTrending].sort((a, b) => (b.average_score || 0) - (a.average_score || 0)),
    movies: reanimeHomeCards(reanimeFeed.new_on_site).filter(card => card.format === "MOVIE"),
    upcoming: reanimeHomeCards(reanimeFeed.upcoming),
  };
}

export function getHomeResult() {
  const key = "og:home:v5";
  return singleFlight(key, async () => {
    const cached = await getAsync(key);
    if (!isFresh(cached)) return refreshHome(key);
    const ttl = Math.max(1, Math.floor((cached.expiresAt - Date.now()) / 1000));
    // Start one refresh on demand, at most one edge cache interval before expiry.
    const leadSeconds = cached.data.source === "anilist" ? 3600 : 30;
    if (cached.data.home && ttl <= leadSeconds) {
      void refreshHome(key).catch(error => console.warn("[home] refresh failed", error.message));
    }
    return { ...cached.data, ttl };
  });
}

function refreshHome(key) {
  // A miss during a background refresh must join the same upstream request.
  return singleFlight(key + ":refresh", async () => {
    const primary = await fetchPrimaryHome().catch(() => null);
    let home = primary;
    let source = "anilist";
    let saveSnapshot = true;
    if (!primary?.trending.length) {
      const [backup, previous] = await Promise.all([
        backupHome().catch(() => null),
        getAsync(key + ":last")
      ]);
      home = backup;
      saveSnapshot = Boolean(backup && !previous?.data?.primary);
      source = "jikan";
      if (!home) {
        home = previous?.data?.home;
        source = "snapshot";
      } else if (previous?.data?.primary) {
        // Keep the original ranking lists until their own snapshot expires.
        for (const section of ["seasonal", "popular", "top", "movies", "upcoming"]) {
          if (section === "upcoming" && home.upcoming.length) continue;
          if (previous.data.home[section]?.length) home[section] = previous.data.home[section];
        }
      }
    }
    const ttl = !home ? 30 : source === "anilist" ? 86400 : 300;
    if (saveSnapshot) {
      await setAsync(key + ":last", { home, primary: source === "anilist" }, 86400000);
    }
    await setAsync(key, { home, source }, ttl * 1000);
    return { home, source, ttl };
  });
}

export async function getOgHome() {
  const { home } = await getHomeResult();
  if (!home) throw new Error("Home temporarily unavailable");
  return home;
}

async function fetchPrimaryHome() {

  const { season, year } = currentAnimeSeason();
  const q = `
    query ($season: MediaSeason, $year: Int) {
      trending: Page(page: 1, perPage: 15) {
        media(type: ANIME, status_not: NOT_YET_RELEASED, sort: TRENDING_DESC, isAdult: false) { ${CARD_FIELDS} }
      }
      seasonal: Page(page: 1, perPage: 20) {
        media(type: ANIME, season: $season, seasonYear: $year, status_not: NOT_YET_RELEASED, sort: POPULARITY_DESC, isAdult: false) { ${CARD_FIELDS} }
      }
      popular: Page(page: 1, perPage: 15) {
        media(type: ANIME, status_not: NOT_YET_RELEASED, sort: POPULARITY_DESC, isAdult: false) { ${CARD_FIELDS} }
      }
      top: Page(page: 1, perPage: 15) {
        media(type: ANIME, status_not: NOT_YET_RELEASED, sort: SCORE_DESC, isAdult: false) { ${CARD_FIELDS} }
      }
      movies: Page(page: 1, perPage: 15) {
        media(type: ANIME, format: MOVIE, status_not: NOT_YET_RELEASED, sort: TRENDING_DESC, isAdult: false) { ${CARD_FIELDS} }
      }
      upcoming: Page(page: 1, perPage: 15) {
        media(type: ANIME, status: NOT_YET_RELEASED, sort: POPULARITY_DESC, isAdult: false) { ${CARD_FIELDS} }
      }
    }
  `;

  const data = await queryAniList(q, { season, year }, 5000, true);
  const trending = (data?.trending?.media || []).map(normalizeCard).filter(Boolean);
  const seasonal = (data?.seasonal?.media || []).map(normalizeCard).filter(Boolean);
  const popular  = (data?.popular?.media  || []).map(normalizeCard).filter(Boolean);
  const top      = (data?.top?.media      || []).map(normalizeCard).filter(Boolean);
  const movies   = (data?.movies?.media   || []).map(normalizeCard).filter(Boolean);
  const upcoming = (data?.upcoming?.media || []).map(normalizeCard).filter(Boolean);

  const payload = {
    trending,
    seasonal: seasonal.length ? seasonal : trending,
    popular:  popular.length  ? popular  : trending,
    top:      top.length      ? top      : trending,
    movies:   movies.length   ? movies   : trending.filter((x) => x.format === "MOVIE"),
    upcoming,
  };

  return payload;
}

function extractCleanSeasons(rootMedia) {
  const seasonsMap = new Map();
  seasonsMap.set(rootMedia.id, rootMedia);

  const edges = rootMedia?.relations?.edges || [];
  for (const edge of edges) {
    const node = edge?.node;
    if (!node || node.type !== "ANIME") continue;
    if (["PREQUEL", "SEQUEL", "PARENT", "SIDE_STORY"].includes(edge.relationType)) {
      if (!seasonsMap.has(node.id)) seasonsMap.set(node.id, node);
    }
  }

  const list = Array.from(seasonsMap.values()).sort((a, b) => {
    const yA = a.startDate?.year || a.seasonYear || 9999;
    const yB = b.startDate?.year || b.seasonYear || 9999;
    if (yA !== yB) return yA - yB;
    return Number(a.id) - Number(b.id);
  });

  let tvIdx = 0;
  return list.map((m) => {
    const isTv = m.format === "TV" || m.format === "TV_SHORT" || m.format === "ONA";
    const t = String(m.title?.english || m.title?.romaji || "").toLowerCase();
    let relation = isTv ? `Season ${++tvIdx}` : (m.format || "Special");
    if (t.includes("final season")) relation = t.includes("part 2") ? "Final Season Part 2" : "Final Season";
    else if (t.includes("season 4") || t.includes("4th season")) relation = "Season 4";
    else if (t.includes("season 3") || t.includes("3rd season")) relation = "Season 3";
    else if (t.includes("season 2") || t.includes("2nd season")) relation = "Season 2";
    else if (t.includes("season 1") || t.includes("1st season")) relation = "Season 1";

    const cover = m.coverImage?.extraLarge || m.coverImage?.large || "";
    return {
      id: encodeOgId(m.id),
      anilist_id: m.id,
      title: m.title?.english || m.title?.romaji || "Untitled",
      relation,
      format: m.format || "TV",
      status: m.status || "FINISHED",
      season: m.season || "FALL",
      year: m.startDate?.year || m.seasonYear || null,
      episodes: m.episodes || null,
      img: cover,
      cover_image: { extraLarge: cover, large: cover },
    };
  });
}

async function fetchMetaJson(url, timeoutMs = 4500) {
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function jikanMediaFallback(anilistId) {
  const mapRes = await fetchMetaJson(`https://api.ani.zip/mappings?anilist_id=${anilistId}`, 3500);
  const malId = Number(mapRes?.mappings?.mal_id) || 0;
  if (!malId) return null;
  const full = await fetchMetaJson(`https://api.jikan.moe/v4/anime/${malId}/full`, 3500);
  const jd = full?.data;
  if (!jd) return null;
  const img = jd.images?.jpg?.large_image_url || jd.images?.jpg?.image_url || "";
  const zipImgs = Array.isArray(mapRes?.images) ? mapRes.images : [];
  const pickZip = (type) => zipImgs.find(x => String(x?.coverType || "").toLowerCase() === type)?.url || "";
  const poster = pickZip("poster") || img;
  const banner = pickZip("fanart") || pickZip("banner") || poster;
  const clearLogo = pickZip("clearlogo") || null;
  const statusMap = { "Currently Airing": "RELEASING", "Finished Airing": "FINISHED", "Not yet aired": "NOT_YET_RELEASED" };
  return {
    id: Number(anilistId),
    idMal: malId,
    type: "ANIME",
    format: String(jd.type || "TV").toUpperCase(),
    status: statusMap[jd.status] || "FINISHED",
    season: jd.season ? String(jd.season).toUpperCase() : null,
    seasonYear: jd.year || jd.aired?.prop?.from?.year || null,
    episodes: jd.episodes || null,
    duration: parseInt(jd.duration, 10) || 24,
    averageScore: jd.score ? Math.round(Number(jd.score) * 10) : 0,
    genres: (jd.genres || []).map(g => g.name).filter(Boolean),
    synonyms: jd.title_synonyms || [],
    description: jd.synopsis || "",
    title: { english: jd.title_english || jd.title || "", romaji: jd.title || "", native: jd.title_japanese || "" },
    coverImage: { extraLarge: poster, large: poster, medium: poster },
    bannerImage: banner,
    clear_logo: clearLogo,
  };
}

async function fetchMalUserRecs(malId) {
  try {
    const r = await fetch(`https://myanimelist.net/anime/${malId}/_/userrecs`, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*" },
      signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return [];
    const html = await r.text();
    const blocks = html.split(/class="borderClass"/g).slice(1, 25);
    const seen = new Set();
    const out = [];
    for (const b of blocks) {
      const m = b.match(/href="https:\/\/myanimelist\.net\/anime\/(\d+)\/[^"]*"[^>]*>\s*<strong>([^<]+)<\/strong>/);
      if (!m) continue;
      const recMalId = Number(m[1]);
      if (!recMalId || recMalId === malId || seen.has(recMalId)) continue;
      seen.add(recMalId);
      const imgMatch = b.match(/data-src="([^"]+)"|src="(https:\/\/cdn\.myanimelist\.net\/images\/anime\/[^"]+)"/);
      const img = (imgMatch?.[1] || imgMatch?.[2] || "").replace("/r/50x70/", "/").replace(/&amp;/g, "&");
      const title = m[2].trim().replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&quot;/g, '"');
      out.push({
        mal_id: recMalId,
        type: "anime",
        title: { english: title, romaji: title, native: "" },
        img,
        poster: img,
        cover_image: { extraLarge: img, large: img, medium: img, small: img },
      });
      if (out.length >= 10) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function enrichFallbackInfo(anilistId, m, baseInfo) {
  let malId = Number(m.idMal) || 0;
  if (!malId) {
    const mapRes = await fetchMetaJson(`https://api.ani.zip/mappings?anilist_id=${anilistId}`, 3500);
    malId = Number(mapRes?.mappings?.mal_id) || 0;
  }

  const [jikanRecs, jikanFull, jikanChars] = malId
    ? await Promise.all([
        fetchMetaJson(`https://api.jikan.moe/v4/anime/${malId}/recommendations`, 2500),
        fetchMetaJson(`https://api.jikan.moe/v4/anime/${malId}/full`, 3500),
        fetchMetaJson(`https://api.jikan.moe/v4/anime/${malId}/characters`, 3500),
      ])
    : [null, null, null];

  if (jikanFull?.data) {
    const jd = jikanFull.data;
    baseInfo.studios = (jd.studios || []).map((s) => s.name).filter(Boolean);
    if (jd.trailer?.youtube_id) {
      baseInfo.trailer = {
        id: jd.trailer.youtube_id,
        site: "youtube",
        thumbnail: jd.trailer.images?.maximum_image_url || jd.trailer.images?.large_image_url || `https://i.ytimg.com/vi/${jd.trailer.youtube_id}/hqdefault.jpg`,
      };
    }
    if (Array.isArray(jd.relations)) {
      baseInfo.relations = jd.relations.flatMap((rel) =>
        (rel.entry || [])
          .filter((e) => e.type === "anime")
          .map((e) => ({
            mal_id: e.mal_id,
            anilist_id: null,
            relationType: String(rel.relation || "RELATED").toUpperCase().replace(/\s+/g, "_"),
            format: "TV",
            status: "FINISHED",
            title: { english: e.name, romaji: e.name, native: "" },
            img: "",
          }))
      );
    }
    if (Array.isArray(jikanChars?.data)) {
      baseInfo.characters = jikanChars.data.slice(0, 12).map((c) => ({
        id: c.character?.mal_id,
        name: c.character?.name || "",
        role: String(c.role || "SUPPORTING").toUpperCase(),
        image: c.character?.images?.jpg?.image_url || c.character?.images?.webp?.image_url || "",
      })).filter((c) => c.name);
    }
  }

  if (Array.isArray(jikanRecs?.data) && jikanRecs.data.length) {
    baseInfo.recommendations = jikanRecs.data.slice(0, 10).map((r) => {
      const e = r?.entry;
      if (!e?.mal_id) return null;
      const img = e.images?.jpg?.large_image_url || e.images?.jpg?.image_url || e.images?.webp?.large_image_url || "";
      return {
        mal_id: Number(e.mal_id),
        type: "anime",
        title: { english: e.title, romaji: e.title, native: "" },
        img,
        poster: img,
        cover_image: { extraLarge: img, large: img, medium: img, small: img },
      };
    }).filter(Boolean);
  } else if (malId) {
    baseInfo.recommendations = await fetchMalUserRecs(malId);
  }
}

export async function getOgAnimeInfo(anilistId) {
  const id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) return { info: null, ttlSec: 60 };

  const cacheKey = `og:info:v4:${id}:${revision(id)}`;
  return singleFlight(cacheKey, () => loadAnimeInfo(id, cacheKey));
}

async function loadAnimeInfo(id, cacheKey) {
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) {
    return { info: cached.data.info, ttlSec: Math.max(0, Math.floor((cached.expiresAt - Date.now()) / 1000)) };
  }

  const q = `
    query ($id: Int) {
      Media(id: $id, type: ANIME) {
        ${CARD_FIELDS}
        synonyms
        duration
        studios(isMain: true) { nodes { name } }
        trailer { id site thumbnail }
        tags { name rank isMediaSpoiler }
        characters(sort: [ROLE, RELEVANCE], perPage: 12) {
          edges {
            role
            node { id name { full } image { large } }
          }
        }
        recommendations(sort: RATING_DESC, perPage: 10) {
          nodes {
            mediaRecommendation { ${CARD_FIELDS} }
          }
        }
        relations {
          edges {
            relationType
            node {
              id idMal type format status season seasonYear startDate { year } episodes
              title { english romaji native }
              coverImage { extraLarge large }
            }
          }
        }
      }
    }
  `;

  const data = await queryAniList(q, { id }, 7000).catch(() => null);
  const m = data?.Media || await jikanMediaFallback(id) || await partnerMedia(id);
  if (!m) return { info: null, ttlSec: 60 };

  const base = normalizeCard(m);
  if (data?.Media) saveCard(base);
  let banner = m.bannerImage || "";

  if (!banner) banner = base.img;

  const info = {
    ...base,
    banner,
    banner_image: banner,
    synonyms: m.synonyms || [],
    duration: m.duration || 24,
    studios: (m.studios?.nodes || []).map((s) => s.name),
    trailer: m.trailer || null,
    tags: (m.tags || []).filter((t) => !t.isMediaSpoiler).slice(0, 12).map((t) => t.name),
    seasons: extractCleanSeasons(m),
    characters: (m.characters?.edges || []).map((e) => ({
      id: e.node?.id,
      name: e.node?.name?.full,
      role: e.role,
      image: e.node?.image?.large,
    })),
    recommendations: (m.recommendations?.nodes || [])
      .map((n) => normalizeCard(n.mediaRecommendation))
      .filter(Boolean),
    relations: (m.relations?.edges || [])
      .filter((e) => e.node?.type === "ANIME")
      .map((e) => ({
        id: encodeOgId(e.node.id),
        anilist_id: e.node.id,
        relationType: e.relationType,
        format: e.node.format,
        status: e.node.status,
        title: e.node.title,
        img: e.node.coverImage?.extraLarge || e.node.coverImage?.large || "",
      })),
  };

  const status = String(m.status || "").toUpperCase();
  let ttlSec = ONE_HOUR_SEC;
  if (status === "FINISHED" || status === "CANCELLED") {
    ttlSec = THIRTY_DAYS_SEC;
  } else if (m.nextAiringEpisode?.timeUntilAiring > 0) {
    ttlSec = Math.max(60, Math.min(Number(m.nextAiringEpisode.timeUntilAiring), ONE_HOUR_SEC));
  }

  if (!data?.Media) {
    await enrichFallbackInfo(id, m, info).catch(() => {});
    [info.recommendations, info.relations] = await resolveMalGroups(info.recommendations, info.relations);
    ttlSec = (info.recommendations.length || info.characters.length) ? 300 : 60;
  }
  await setAsync(cacheKey, { info, ttlSec }, ttlSec * 1000);
  return { info, ttlSec };
}

export async function getOgRecent(page = 1, perPage = 12) {

  const p = Number.isSafeInteger(Number(page)) ? Math.max(1, Number(page)) : 1;
  const limit = Math.min(30, Math.max(1, Math.floor(Number(perPage)) || 12));
  const feed = await recentPage(p * limit);
  const hasHistory = moreRecent();
  if (hasHistory && feed.length <= (p - 1) * limit) return null;
  const sliced = feed.slice((p - 1) * limit, p * limit);
  const aniMap = new Map(sliced.map(x => [x.anilistId, readCard(x.anilistId)]));
  const missing = sliced.filter(x => !aniMap.get(x.anilistId) && ( !x.fallbackTitle || !x.fallbackCover || !x.status || !x.format || !x.year));
  const ids = [...new Set(missing.map(x => Number(x.anilistId)))].slice(0, 50);
  if (ids.length) {
    try {
      const q = `query ($ids: [Int]) { Page(page: 1, perPage: 50) { media(id_in: $ids, type: ANIME) { ${CARD_FIELDS} } } }`;
      const gData = await singleFlight("cards:" + ids.join(","), () => queryAniList(q, { ids }, 1800));
      for (const m of gData?.Page?.media || []) {
        const card = normalizeCard(m);
        saveCard(card);
        aniMap.set(Number(m.id), card);
      }
    } catch {}
  }

  const unresolved = sliced.filter(x => !aniMap.get(x.anilistId) && (!x.malId || !x.fallbackTitle));
  const pendingMetadata = partnerLookup("anilist", unresolved.map(x => x.anilistId));
  // A recent card only needs its own episode and local view count.
  const lookups = new Map();
  const epLookupResults = await Promise.all(sliced.map(item => {
    const id = Number(item.anilistId);
    if (!lookups.has(id)) {
      lookups.set(id, Promise.all([
        readEpisodes(id),
        getAnimeViewsMap(id).catch(() => new Map()),
      ]));
    }
    return lookups.get(id);
  }));

  const extra = await pendingMetadata;
  const results = sliced.map((item, idx) => {
    const card = aniMap.get(Number(item.anilistId));
    const cover = card?.img || item.fallbackCover || "";
    const banner = card?.banner_image || item.fallbackBanner || cover;
    const epNum = Number(item.epNum);
    const metadata = extra.get(item.anilistId);
    const fallbackTitle = item.fallbackTitle || metadata?.title || "Untitled";
    const [cachedEpisodes, views] = epLookupResults[idx];
    const epData = cachedEpisodes?.episodes;
    const matchedEp = Array.isArray(epData) ? epData.find((e) => Number(e.ep_num || e.number) === epNum) : null;
    const isRealEpThumb = (u) => typeof u === "string" && (u.includes("thetvdb.com") || u.includes("image.tmdb.org") || u.startsWith("https://anipm.pk/api/anime/art/still/"));
    const epImage =
      item.still ||
      (isRealEpThumb(matchedEp?.img) ? matchedEp.img : "") ||
      banner ||
      cover;
    return {
      id: encodeOgId(item.anilistId),
      anilist_id: Number(item.anilistId),
      mal_id: card?.mal_id || item.malId || metadata?.malId || null,
      type: "anime",
      aired_at: item.airedAt,
      ep_num: epNum,
      ep_name: item.epTitle || matchedEp?.name || `Episode ${epNum}`,
      ep_image: epImage,
      title: card?.title || { romaji: fallbackTitle, english: fallbackTitle, native: "" },
      status: card?.status || item.status || "RELEASING",
      is_adult: false,
      format: card?.format || item.format || "TV",
      year: card?.year || item.year || new Date().getUTCFullYear(),
      cover_image: card?.cover_image || { extraLarge: cover, large: cover, medium: cover, small: cover },
      img: cover,
      poster: cover,
      banner,
      banner_image: banner,
      sub: item.sub,
      dub: item.dub,
      views: views.get(epNum) || 0,
    };
  });

  const payload = {
    results,
    total: feed.length + Number(hasHistory),
    current_page: p,
    has_next_page: p * limit < feed.length || hasHistory,
    last_page: Math.ceil((feed.length + Number(hasHistory)) / limit),
  };
  if (hasHistory && sliced.length < limit) Object.defineProperty(payload, "_incomplete", { value: true });
  return payload;
}

const SORT_MAP = {
  POPULARITY: "POPULARITY_DESC",
  POPULAR: "POPULARITY_DESC",
  POPULARITY_DESC: "POPULARITY_DESC",
  AVERAGE_SCORE: "SCORE_DESC",
  SCORE: "SCORE_DESC",
  TOP_RATED: "SCORE_DESC",
  SCORE_DESC: "SCORE_DESC",
  DATE_DESC: "START_DATE_DESC",
  NEWEST: "START_DATE_DESC",
  RELEASE_DATE: "START_DATE_DESC",
  START_DATE_DESC: "START_DATE_DESC",
  FAVOURITES: "FAVOURITES_DESC",
  FAVORITES: "FAVOURITES_DESC",
  FAVOURITES_DESC: "FAVOURITES_DESC",
  TRENDING: "TRENDING_DESC",
  TRENDING_DESC: "TRENDING_DESC",
  UPDATED: "UPDATED_AT_DESC",
  UPDATED_AT_DESC: "UPDATED_AT_DESC",
  TITLE: "TITLE_ROMAJI",
  TITLE_ROMAJI: "TITLE_ROMAJI",
};

export async function getOgSearch(params = {}) {
  const page = Number.isSafeInteger(Number(params.page)) ? Math.max(1,Number(params.page)) : 1;
  const perPage = Math.min(50, Math.max(1, Math.floor(Number(params.per_page)) || 20));
  const query = String(params.query || "").trim();
  const rawSort = String(params.sort || "POPULARITY_DESC").trim().toUpperCase();
  const sort = SORT_MAP[rawSort] || (query ? "SEARCH_MATCH" : "POPULARITY_DESC");
  const cacheKey = `og:search:v5:${JSON.stringify({ ...params, page, perPage, query, sort })}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  const vars = { page, perPage, sort: [sort] };
  if (query) vars.search = query;
  if (params.season) vars.season = String(params.season).toUpperCase();
  if (params.year) vars.seasonYear = Number(params.year);
  if (params.status) {
    const st = String(params.status).trim().toUpperCase();
    vars.status = st === "UPCOMING" ? "NOT_YET_RELEASED" : st;
  }
  if (params.format) vars.format = String(params.format).toUpperCase();
  if (params.country) vars.countryOfOrigin = String(params.country).toUpperCase();
  if (params.source) vars.source = String(params.source).toUpperCase();
  if (params.genres) {
    vars.genre_in = String(params.genres).split(",").map((g) => g.trim()).filter(Boolean);
  }
  if (params.tags) {
    vars.tag_in = String(params.tags).split(",").map((t) => t.trim()).filter(Boolean);
  }

  const q = `
    query (
      $page: Int, $perPage: Int, $search: String, $sort: [MediaSort],
      $season: MediaSeason, $seasonYear: Int, $status: MediaStatus,
      $format: MediaFormat, $genre_in: [String], $tag_in: [String],
      $countryOfOrigin: CountryCode, $source: MediaSource
    ) {
      Page(page: $page, perPage: $perPage) {
        pageInfo { total currentPage lastPage hasNextPage }
        media(
          type: ANIME, isAdult: false, search: $search, sort: $sort,
          season: $season, seasonYear: $seasonYear, status: $status,
          format: $format, genre_in: $genre_in, tag_in: $tag_in,
          countryOfOrigin: $countryOfOrigin, source: $source
        ) { ${CARD_FIELDS} }
      }
    }
  `;

  const eligible = canSearchAniPM(vars);
  const data = eligible
    ? await combinedSearch(vars, args => queryAniList(q, args, 1700, false))
    : await singleFlight(cacheKey, () => queryAniList(q, vars, 7000)).catch(() => null);
  if (!data) return null;
  const results = data.Page.media.map(m => {
    const card = normalizeCard(m);
    if (card && eligible && !m.idMal) card.mal_id = null;
    return card;
  }).filter(Boolean);
  const pageInfo = data?.Page?.pageInfo || { total: results.length, currentPage: page, lastPage: page, hasNextPage: false };
  const payload = {
    results,
    total: Number(pageInfo.total) || results.length,
    current_page: Number(pageInfo.currentPage) || page,
    last_page: Number(pageInfo.lastPage) || page,
    has_next_page: Boolean(pageInfo.hasNextPage),
    per_page: perPage,
    pageInfo,
  };
  if (!eligible) await setAsync(cacheKey, payload, results.length ? 300000 : 60000);
  if (data.Page?.partial) {
    Object.defineProperty(payload, "_partial", { value: true, enumerable: false });
  }
  if (payload.has_next_page && results.length < perPage) Object.defineProperty(payload, "_incomplete", { value: true });
  return payload;
}

export async function getOgSchedule(dateParam = null) {
  const baseDate = dateParam ? new Date(dateParam) : new Date();
  const validDate = Number.isNaN(baseDate.getTime()) ? new Date() : baseDate;
  const dayKey = validDate.toISOString().slice(0, 10);

  const cacheKey = `og:schedule:v5:${process.env.ANIMESCHEDULE_TOKEN ? "as" : "base"}:${dayKey}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  // 1. Primary: AniList airingSchedules
  const dayStart = Math.floor(Date.UTC(validDate.getUTCFullYear(), validDate.getUTCMonth(), validDate.getUTCDate(), 0, 0, 0) / 1000) - 86400;
  const weekEnd = dayStart + 7 * 86400;
  const q = `
    query ($start: Int, $end: Int) {
      Page(page: 1, perPage: 50) {
        airingSchedules(airingAt_greater: $start, airingAt_lesser: $end, sort: TIME) {
          id
          episode
          airingAt
          media { ${CARD_FIELDS} isAdult }
        }
      }
    }
  `;

  try {
    const data = await queryAniList(q, { start: dayStart, end: weekEnd }, 7000);
    const results = (data?.Page?.airingSchedules || [])
      .filter((s) => s?.media && !s.media.isAdult)
      .map((s) => ({
        ...normalizeCard(s.media),
        episode: s.episode,
        ep_num: s.episode,
        airing_ep: s.episode,
        airingAt: s.airingAt,
        airing_at: s.airingAt * 1000,
        aired_at: s.airingAt * 1000,
        air_type: "sub",
        is_dub: false,
      }));
    if (results.length) {
      const adjusted = await scheduledTimes(results, validDate);
      if (adjusted.length) await setAsync(cacheKey, adjusted, 15 * 60_000);
      return adjusted;
    }
  } catch {}

  // 2. Fallback: Jikan (MAL) schedules
  const jikanSched = await fetchJsonSafe("https://api.jikan.moe/v4/schedules?sfw=true", {}, 4000).catch(() => null);
  const [mapped] = await resolveMalGroups((jikanSched?.data || []).map(jikanToCard).filter(Boolean));
  const fallbackRows = mapped.map(card => ({
    ...card,
    episode: card.episodes || 1,
    ep_num: card.episodes || 1,
    airing_ep: card.episodes || 1,
    airingAt: Math.floor(validDate.getTime() / 1000),
    airing_at: validDate.getTime(),
    aired_at: validDate.getTime(),
    air_type: "sub",
    is_dub: false,
  }));
  const adjusted = await scheduledTimes(fallbackRows, validDate);
  if (adjusted.length) await setAsync(cacheKey, adjusted, 5 * 60_000);
  return adjusted;
}

export async function getOgRandom() {
  const { home } = await getHomeResult();
  if (!home) return { id: encodeOgId(21), anilist_id: 21 };
  const pool = [...(home.trending || []), ...(home.popular || []), ...(home.top || [])];
  if (!pool.length) return { id: encodeOgId(21), anilist_id: 21 };
  const picked = pool[Math.floor(Math.random() * pool.length)];
  return picked;
}
