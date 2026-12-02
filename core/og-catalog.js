/**
 * OG Animetsu Catalog, Discovery & Metadata Engine for Metsu-API
 * - Infinite Recent: AniPM + ReAnime + Gotaku + Batch AniList GraphQL
 * - Home & Rails: Single batched AniList GraphQL query (trending, seasonal, popular, top, upcoming)
 * - Info: Full AniList metadata + clean franchise seasons + TMDB/Gotaku backdrop enrichment
 * - Search, Schedule, Random & Filter Enums
 * - Smart Caching: FINISHED = 30d, RELEASING = 1h (clamped to nextAiringEpisode), Recent = 30m
 */
import { getAsync, setAsync, isFresh } from "./smartcache.js";
import { getOgEpisodes } from "./og-episodes.js";
import { encodeOgId } from "./og-id.js";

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

async function queryAniList(query, variables = {}, timeoutMs = 6000) {
  const payload = JSON.stringify({ query, variables });
  const res = await fetch(ANILIST_GQL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UA,
    },
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => null);

  if (res?.ok) {
    const json = await res.json();
    if (!json.errors?.length || json.data) return json.data;
  }

  // Fallback on 429 / error: AniList Web GraphQL (anilist.co/graphql)
  const creds = await getAniListWebCreds();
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

export async function getOgHome() {
  const cacheKey = "og:home:v4";
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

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

  const data = await queryAniList(q, { season, year }, 7000);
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

  if (payload.trending.length) {
    await setAsync(cacheKey, payload, 24 * 60 * 60_000);
  }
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

async function fetchGotakuBackdrop(title) {
  if (!title) return null;
  try {
    const res = await fetchJsonSafe(`https://gotaku.to/api/v1/titles?q=${encodeURIComponent(title)}`, { Referer: "https://gotaku.to/" }, 3500);
    const first = Array.isArray(res?.data) ? res.data[0] : null;
    return first?.backdrop_url || null;
  } catch {
    return null;
  }
}

export async function getOgAnimeInfo(anilistId) {
  const id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) return { info: null, ttlSec: 60 };

  const cacheKey = `og:info:v2:${id}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) {
    return { info: cached.data.info, ttlSec: cached.data.ttlSec || 300 };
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

  const data = await queryAniList(q, { id }, 7000);
  const m = data?.Media;
  if (!m) return { info: null, ttlSec: 60 };

  const base = normalizeCard(m);
  let banner = m.bannerImage || "";
  if (!banner) {
    const tmdbBackdrop = await fetchGotakuBackdrop(m.title?.english || m.title?.romaji);
    if (tmdbBackdrop) banner = tmdbBackdrop;
  }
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

  await setAsync(cacheKey, { info, ttlSec }, ttlSec * 1000);
  return { info, ttlSec };
}

export async function getOgRecent(page = 1, perPage = 12) {
  const p = Math.max(1, Number(page) || 1);
  const limit = Math.min(30, Math.max(1, Number(perPage) || 12));
  const cacheKey = `og:recent:v6:${p}:${limit}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  // Fetch AniPM + Gotaku (+ ReAnime home on page 1) in parallel
  const tasks = [
    fetchJsonSafe(`https://anipm.pk/api/anime/latest-episodes?page=${p}&limit=${limit}`, { Referer: "https://anipm.pk/" }, 5000),
    fetchJsonSafe(`https://gotaku.to/api/v1/titles?page=${p}&limit=${limit}`, { Referer: "https://gotaku.to/" }, 5000),
  ];
  if (p === 1) {
    tasks.push(fetchJsonSafe("https://reanime.cz/api/v1/home", {}, 5000));
  }

  const [anipmRes, gotakuRes, reanimeRes] = await Promise.allSettled(tasks);
  const merged = [];
  const seen = new Set();

  const pushEntry = (entry) => {
    const aid = Number(entry?.anilistId);
    const ep = Number(entry?.epNum);
    if (!Number.isFinite(aid) || aid <= 0 || !Number.isFinite(ep) || ep < 1) return;
    const key = `${aid}:${ep}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(entry);
  };

  // 1. Page 1 boost: ReAnime latest_aired
  if (reanimeRes?.status === "fulfilled" && Array.isArray(reanimeRes.value?.latest_aired)) {
    for (const item of reanimeRes.value.latest_aired) {
      pushEntry({
        anilistId: item.anilist_id,
        epNum: item.episode || item.latest_episode || 1,
        epTitle: null,
        airedAt: item.aired_at ? Date.parse(item.aired_at) : Date.now(),
        fallbackCover: item.cover_image?.extra_large || item.cover_image?.large || "",
        fallbackTitle: item.title?.english || item.title?.romaji || "",
        sub: true,
        dub: Boolean(item.dub),
      });
    }
  }

  // 2. Primary infinite feed: AniPM latest-episodes
  if (anipmRes.status === "fulfilled" && Array.isArray(anipmRes.value?.items)) {
    for (const item of anipmRes.value.items) {
      pushEntry({
        anilistId: item.anilistId,
        epNum: item.epNumber,
        epTitle: item.epTitle || null,
        airedAt: item.aired ? Date.parse(item.aired) : Date.now(),
        fallbackCover: item.poster ? (item.poster.startsWith("/") ? `https://anipm.pk${item.poster}` : item.poster) : "",
        fallbackBanner: item.still ? (item.still.startsWith("/") ? `https://anipm.pk${item.still}` : item.still) : "",
        fallbackTitle: item.title || "",
        sub: item.sub !== false,
        dub: Boolean(item.dub),
      });
    }
  }

  // 3. Extra uptime/freshness backup: Gotaku titles
  if (gotakuRes.status === "fulfilled" && Array.isArray(gotakuRes.value?.data)) {
    for (const item of gotakuRes.value.data) {
      const epNum = item.episodes?.latest_sub || item.episodes?.latest_dub || 1;
      pushEntry({
        anilistId: item.anilist_id,
        epNum,
        epTitle: null,
        airedAt: Date.now(),
        fallbackCover: item.poster_url || "",
        fallbackBanner: item.backdrop_url || item.banner_url || item.poster_url || "",
        fallbackTitle: item.name || "",
        sub: Boolean(item.episodes?.latest_sub),
        dub: Boolean(item.episodes?.latest_dub),
      });
    }
  }

  // Single batch AniList GraphQL enrichment for crisp HD posters & metadata
  const ids = [...new Set(merged.map((x) => Number(x.anilistId)))].slice(0, 50);
  const aniMap = new Map();
  if (ids.length) {
    try {
      const q = `query ($ids: [Int]) { Page(page: 1, perPage: 50) { media(id_in: $ids, type: ANIME) { ${CARD_FIELDS} } } }`;
      const gData = await queryAniList(q, { ids }, 6000);
      for (const m of gData?.Page?.media || []) {
        aniMap.set(Number(m.id), normalizeCard(m));
      }
    } catch {}
  }

  const filtered = merged.filter((item) => {
    const card = aniMap.get(Number(item.anilistId));
    const maxEps = Number(card?.episodes) || 0;
    return maxEps <= 0 || Number(item.epNum) <= maxEps;
  });
  const sliced = filtered.slice(0, limit);
  const epLookupResults = await Promise.allSettled(
    sliced.map((item) =>
      Promise.race([
        getOgEpisodes(item.anilistId),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3500)),
      ])
    )
  );

  const results = sliced.map((item, idx) => {
    const card = aniMap.get(Number(item.anilistId));
    const cover = card?.img || item.fallbackCover || "";
    const banner = card?.banner_image || cover;
    const epNum = Number(item.epNum);
    const epData = epLookupResults[idx]?.status === "fulfilled" ? epLookupResults[idx].value?.episodes : null;
    const matchedEp = Array.isArray(epData) ? epData.find((e) => Number(e.ep_num || e.number) === epNum) : null;
    const isRealEpThumb = (u) => typeof u === "string" && (u.includes("thetvdb.com") || u.includes("image.tmdb.org"));
    const epImage =
      (isRealEpThumb(matchedEp?.img) ? matchedEp.img : "") ||
      banner ||
      cover;
    return {
      id: encodeOgId(item.anilistId),
      anilist_id: Number(item.anilistId),
      mal_id: card?.mal_id || Number(item.anilistId),
      type: "anime",
      aired_at: Number.isFinite(item.airedAt) ? item.airedAt : Date.now(),
      ep_num: epNum,
      ep_name: item.epTitle || matchedEp?.name || `Episode ${epNum}`,
      ep_image: epImage,
      title: card?.title || { romaji: item.fallbackTitle || "Untitled", english: item.fallbackTitle || "Untitled", native: "" },
      status: card?.status || "RELEASING",
      is_adult: false,
      format: card?.format || "TV",
      year: card?.year || new Date().getUTCFullYear(),
      cover_image: card?.cover_image || { extraLarge: cover, large: cover, medium: cover, small: cover },
      img: cover,
      poster: cover,
      banner,
      banner_image: banner,
      sub: item.sub,
      dub: item.dub,
      views: matchedEp?.views || 0,
    };
  });

  const payload = {
    results,
    total: 240,
    current_page: p,
    has_next_page: results.length >= Math.min(limit, 8),
    last_page: 20,
  };

  if (results.length) {
    await setAsync(cacheKey, payload, 30 * 60_000);
  }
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
  const page = Math.max(1, Number(params.page) || 1);
  const perPage = Math.min(50, Math.max(1, Number(params.per_page) || 20));
  const query = String(params.query || "").trim();
  const rawSort = String(params.sort || "POPULARITY_DESC").trim().toUpperCase();
  const sort = SORT_MAP[rawSort] || (query ? "SEARCH_MATCH" : "POPULARITY_DESC");
  const cacheKey = `og:search:v3:${JSON.stringify({ ...params, page, perPage, query, sort })}`;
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

  const data = await queryAniList(q, vars, 7000);
  const results = (data?.Page?.media || []).map(normalizeCard).filter(Boolean);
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
  await setAsync(cacheKey, payload, 5 * 60_000);
  return payload;
}

export async function getOgSchedule(dateParam = null) {
  const baseDate = dateParam ? new Date(dateParam) : new Date();
  const validDate = Number.isNaN(baseDate.getTime()) ? new Date() : baseDate;
  const dayKey = validDate.toISOString().slice(0, 10);

  const cacheKey = `og:schedule:v4:${dayKey}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  // 1. Primary: ReAnime Schedule API (week -1, 0, +1) with sub/dub tags (skips raw)
  try {
    const tz = encodeURIComponent("UTC");
    const [resPrev, resCurr, resNext] = await Promise.allSettled([
      fetchJsonSafe(`https://reanime.cz/api/v1/schedule?tz=${tz}&week=-1`, {}, 5000),
      fetchJsonSafe(`https://reanime.cz/api/v1/schedule?tz=${tz}&week=0`, {}, 5000),
      fetchJsonSafe(`https://reanime.cz/api/v1/schedule?tz=${tz}&week=1`, {}, 5000),
    ]);

    const allDays = [];
    if (resPrev.status === "fulfilled" && Array.isArray(resPrev.value?.schedule)) allDays.push(...resPrev.value.schedule);
    if (resCurr.status === "fulfilled" && Array.isArray(resCurr.value?.schedule)) allDays.push(...resCurr.value.schedule);
    if (resNext.status === "fulfilled" && Array.isArray(resNext.value?.schedule)) allDays.push(...resNext.value.schedule);

    if (allDays.length) {
      const items = [];
      const seen = new Set();
      for (const day of allDays) {
        for (const ep of day.episodes || []) {
          const airType = String(ep.air_type || "sub").toLowerCase();
          if (airType === "raw") continue;

          const anilistId = ep.anilist_id || ep.mal_id;
          const uniqueKey = `${anilistId}_${ep.episode_number}_${airType}_${ep.episode_date}`;
          if (seen.has(uniqueKey)) continue;
          seen.add(uniqueKey);

          const airDate = ep.episode_date ? new Date(ep.episode_date) : null;
          const airMs = airDate && !Number.isNaN(airDate.getTime()) ? airDate.getTime() : Date.now();
          const hdCover = ep.cover_image?.extra_large || ep.cover_image?.large || ep.cover_image?.medium || "";

          const rawAid = ep.anilist_id || ep.mal_id || ep.anime_id;
          const ogId = ep.anilist_id ? encodeOgId(ep.anilist_id) : String(rawAid);

          items.push({
            id: ogId,
            anime_id: ogId,
            anilist_id: ep.anilist_id || null,
            mal_id: ep.mal_id || null,
            airing_at: airMs,
            aired_at: airMs,
            airing_ep: ep.episode_number,
            ep_num: ep.episode_number,
            episode: ep.episode_number,
            air_type: airType,
            is_dub: airType === "dub",
            subbed: ep.subbed || 0,
            dubbed: ep.dubbed || 0,
            title: {
              english: ep.title?.english || ep.title?.romaji || ep.title?.user_preferred || "Untitled",
              romaji: ep.title?.romaji || ep.title?.english || ep.title?.user_preferred || "Untitled",
              native: ep.title?.native || "",
            },
            cover_image: {
              extraLarge: hdCover,
              large: ep.cover_image?.large || hdCover,
              medium: ep.cover_image?.medium || hdCover,
              small: ep.cover_image?.small || hdCover,
            },
            img: hdCover,
            poster: hdCover,
            banner: hdCover,
            banner_image: hdCover,
            format: ep.format || "TV",
            color: ep.cover_image?.color || "#e4ae5d",
            average_score: ep.average_score || 80,
            duration: 24,
            delayed: ep.airing_status === "delayed-air" ? (ep.delayed_text || "Delayed") : null,
          });
        }
      }
      if (items.length) {
        await setAsync(cacheKey, items, 15 * 60_000);
        return items;
      }
    }
  } catch {}

  // 2. Fallback: AniList GraphQL airingSchedules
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

  await setAsync(cacheKey, results, 15 * 60_000);
  return results;
}

export async function getOgRandom() {
  const home = await getOgHome();
  const pool = [...(home.trending || []), ...(home.popular || []), ...(home.top || [])];
  if (!pool.length) return { id: encodeOgId(21), anilist_id: 21 };
  const picked = pool[Math.floor(Math.random() * pool.length)];
  return picked;
}
