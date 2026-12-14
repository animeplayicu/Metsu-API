import { getFlixCatalog } from "./flix-catalog.js";
/**
 * Multi-Source Episode List Merger (AniList + AniZip + AniPM + ReAnime/TMDB)
 * - FINISHED: 30-day smartcache & Cloudflare CDN cache (2592000s)
 * - RELEASING: 1-hour max CDN cache (3600s), dynamically clamped to nextAiringEpisode.timeUntilAiring
 */
import { getMedia } from "./anilist.js";
import { getAsync, setAsync, isFresh } from "./smartcache.js";
import { getAnimeViewsMap } from "./views.js";
import { encodeOgId } from "./og-id.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60; // 2592000
const ONE_HOUR_SEC = 60 * 60;              // 3600
const TMDB_API_KEY = (typeof process !== "undefined" && process.env?.TMDB_API_KEY) || "3b0fa3c43dea59ff255ee83f04849655";

async function fetchTmdbSeasonStills(anizip, anizipMap) {
  const tmdbId = anizip?.mappings?.themoviedb_id;
  if (!tmdbId || anizip?.mappings?.type === "MOVIE") return new Map();

  // Determine TMDB season number from AniZip episode metadata (fallback: Season 1)
  let seasonNum = 1;
  for (const ep of anizipMap.values()) {
    const sn = Number(ep?.seasonNumber);
    if (Number.isFinite(sn) && sn >= 1) {
      seasonNum = sn;
      break;
    }
  }

  const out = new Map();
  try {
    const data = await fetchJsonSafe(
      `https://api.themoviedb.org/3/tv/${encodeURIComponent(tmdbId)}/season/${seasonNum}?api_key=${TMDB_API_KEY}`,
      {},
      4500
    );
    const eps = Array.isArray(data?.episodes) ? data.episodes : [];
    for (let i = 0; i < eps.length; i++) {
      const e = eps[i];
      const n = Number(e?.episode_number) || (i + 1);
      if (e?.still_path || e?.name || e?.overview) {
        out.set(n, {
          image: e.still_path ? `https://image.tmdb.org/t/p/w780${e.still_path}` : "",
          title: e.name || "",
          desc: e.overview || "",
        });
      }
    }
  } catch {}
  return out;
}

function normTitle(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchJsonSafe(url, headers = {}, timeoutMs = 4500) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchReanimeEpisodes(media) {
  const titles = [media?.title?.english, media?.title?.romaji, media?.title?.native].filter(Boolean);
  if (!titles.length) return [];

  for (const q of titles.slice(0, 2)) {
    try {
      const search = await fetchJsonSafe(`https://reanime.cz/api/v1/search?q=${encodeURIComponent(q)}&limit=10`, {}, 4500);
      const list = Array.isArray(search?.data) ? search.data : (Array.isArray(search?.results) ? search.results : []);
      if (!list.length) continue;

      const targetNorm = normTitle(q);
      const match =
        list.find((x) => Number(x.anilistId || x.anilist_id) === Number(media.id)) ||
        list.find((x) => normTitle(x.title) === targetNorm || normTitle(x.romaji) === targetNorm) ||
        list[0];

      const slugOrId = match?.slug || match?.id;
      if (!slugOrId) continue;

      const epRes = await fetchJsonSafe(`https://reanime.cz/api/v1/anime/${encodeURIComponent(slugOrId)}/episodes?limit=2000`, {}, 5000);
      if (Array.isArray(epRes?.data) && epRes.data.length) {
        return epRes.data;
      }
    } catch {}
  }
  return [];
}

function computeDynamicTtlSec(media, episodesCount) {
  const status = String(media?.status || "").toUpperCase();
  if (status === "FINISHED" || status === "CANCELLED") {
    return episodesCount > 0 ? THIRTY_DAYS_SEC : 300;
  }
  if (status === "NOT_YET_RELEASED") {
    const until = Number(media?.nextAiringEpisode?.timeUntilAiring);
    if (Number.isFinite(until) && until > 60) return Math.min(until, ONE_HOUR_SEC);
    return 900;
  }

  // RELEASING: 1h default, clamped to exact nextAiringEpisode countdown
  const until = Number(media?.nextAiringEpisode?.timeUntilAiring);
  if (Number.isFinite(until) && until > 0) {
    // If episode just aired recently (next ep is ~6.9+ days away and count may still be catching up),
    // use a short 5-min TTL so AniPM/AniZip updates appear quickly.
    if (until > 6 * 24 * 3600 + 20 * 3600) {
      return 300;
    }
    return Math.max(60, Math.min(until, ONE_HOUR_SEC));
  }
  return ONE_HOUR_SEC;
}

export async function getOgEpisodes(anilistId) {
  const id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) {
    return { episodes: [], ttlSec: 60 };
  }

  const cacheKey = `og:eps:v5:${id}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) {
    const viewsMap = await getAnimeViewsMap(id).catch(() => new Map());
    const episodes = cached.data.episodes.map((ep) => ({
      ...ep,
      views: viewsMap.get(Number(ep.ep_num)) ?? ep.views ?? 0,
    }));
    return {
      episodes,
      ttlSec: cached.data.ttlSec || 300,
      cache: "HIT",
    };
  }

  // Parallel primary fetches: AniList + AniZip + AniPM
  const [mediaRes, anizipRes, anipmRes] = await Promise.allSettled([
    getMedia(id),
    fetchJsonSafe(`https://api.ani.zip/mappings?anilist_id=${id}`, {}, 4500),
    fetchJsonSafe(`https://anipm.pk/api/anime/ani/${id}`, { Referer: "https://anipm.pk/" }, 4500),
  ]);

  const media = mediaRes.status === "fulfilled" ? mediaRes.value : null;
  const anizip = anizipRes.status === "fulfilled" ? anizipRes.value : null;
  const anipm = anipmRes.status === "fulfilled" ? anipmRes.value : null;

  const status = String(media?.status || anipm?.status || "").toUpperCase();
  if (status === "NOT_YET_RELEASED") {
    const ttlSec = computeDynamicTtlSec(media, 0);
    await setAsync(cacheKey, { episodes: [], ttlSec }, ttlSec * 1000);
    return { episodes: [], ttlSec, cache: "MISS" };
  }

  // Index AniZip episodes (filter out specials like S1, OP, ED & future episodes)
  const nowMs = Date.now();
  const anizipMap = new Map();
  if (anizip?.episodes && typeof anizip.episodes === "object") {
    for (const [k, ep] of Object.entries(anizip.episodes)) {
      if (!ep) continue;
      const rawNum = String(ep.episode || k).trim();
      if (!/^\d+$/.test(rawNum)) continue;
      const n = Number(rawNum);
      if (n < 1) continue;
      if (ep.airDateUtc || ep.airDate) {
        const airMs = Date.parse(ep.airDateUtc || ep.airDate);
        if (Number.isFinite(airMs) && airMs - nowMs > 24 * 3600 * 1000) continue;
      }
      if (!anizipMap.has(n)) anizipMap.set(n, ep);
    }
  }

  // Index AniPM episodes
  const anipmMap = new Map();
  if (Array.isArray(anipm?.episodes)) {
    for (const ep of anipm.episodes) {
      const n = Number(ep?.number);
      if (Number.isFinite(n) && n >= 1 && !anipmMap.has(n)) anipmMap.set(n, ep);
    }
  }

  const anizipMax = anizipMap.size ? Math.max(...anizipMap.keys()) : 0;
  const anipmMax = Math.max(
    Number(anipm?.episodeCount) || 0,
    Number(anipm?.subCount) || 0,
    anipmMap.size ? Math.max(...anipmMap.keys()) : 0
  );
  const anilistAired = media?.nextAiringEpisode?.episode
    ? Math.max(0, Number(media.nextAiringEpisode.episode) - 1)
    : (status === "FINISHED" ? (Number(media?.episodes) || 0) : 0);

  // Fetch ReAnime (TMDB w780 stills + filler/recap + latest eps) if RELEASING or missing images/episodes
  let hasMissingImages = false;
  for (let n = 1; n <= Math.max(anizipMax, anipmMax); n++) {
    if (!anizipMap.get(n)?.image) { hasMissingImages = true; break; }
  }
  const needReanime = status === "RELEASING" || anipmMax > anizipMax || anizipMax === 0 || hasMissingImages;
  const [reanimeList, tmdbMap] = await Promise.all([
    needReanime && media ? fetchReanimeEpisodes(media) : Promise.resolve([]),
    (hasMissingImages || anipmMax > anizipMax) && anizip?.mappings?.themoviedb_id
      ? fetchTmdbSeasonStills(anizip, anizipMap)
      : Promise.resolve(new Map()),
  ]);
  const reanimeMap = new Map();
  for (const ep of reanimeList) {
    const n = Number(ep?.episode_number);
    if (Number.isFinite(n) && n >= 1 && !reanimeMap.has(n)) reanimeMap.set(n, ep);
  }
  const reanimeMax = reanimeMap.size ? Math.max(...reanimeMap.keys()) : 0;

  const anilistTotal = Number(media?.episodes) || 0;
  let totalMax = Math.max(anizipMax, anipmMax, reanimeMax, anilistAired);
  if ((status === "FINISHED" || status === "CANCELLED") && anilistTotal > 0) {
    totalMax = anilistTotal;
  } else if (anilistTotal > 0) {
    totalMax = Math.min(totalMax, anilistTotal);
  }
  if (status === "RELEASING" && anilistAired > 0) {
    totalMax = Math.min(totalMax, anilistAired + 1);
  }
  const fallbackArt = anipm?.banner || anipm?.poster
    ? (String(anipm.banner || anipm.poster).startsWith("/") ? `https://anipm.pk${anipm.banner || anipm.poster}` : (anipm.banner || anipm.poster))
    : "";

  const episodes = [];
  for (let n = 1; n <= totalMax; n++) {
    const az = anizipMap.get(n);
    const pm = anipmMap.get(n);
    const re = reanimeMap.get(n);
    const tm = tmdbMap.get(n);

    // Skip episodes that haven't aired yet when AniList gives exact nextAiringEpisode
    if (status === "RELEASING" && anilistAired > 0 && n > anilistAired && !pm && !re?.playable) {
      continue;
    }

    const title =
      az?.title?.en ||
      az?.title?.["x-jat"] ||
      tm?.title ||
      pm?.title ||
      re?.title ||
      `Episode ${n}`;

    const desc =
      az?.overview ||
      tm?.desc ||
      re?.description ||
      pm?.description ||
      "";

    let img = az?.image || "";
    if (!img && tm?.image) img = tm.image;
    if (!img) img = fallbackArt;

    const airDate = az?.airDate || pm?.aired || re?.aired || null;
    const airedAt = az?.airDateUtc || airDate || "";
    const runtime = Number(az?.runtime || az?.length || tm?.runtime || media?.duration) || 24;
    const isFiller = Boolean(re?.is_filler);
    const isRecap = Boolean(re?.is_recap);

    episodes.push({
      id: `${encodeOgId(id)}-ep-${n}`,
      ep_num: n,
      number: n,
      name: title,
      title,
      img,
      image: img,
      desc,
      description: desc,
      airDate,
      aired_at: airedAt,
      runtime,
      duration: runtime,
      views: 0,
      is_filler: isFiller,
      isFiller,
      isRecap,
      sub: pm ? Boolean(pm.sub) : (re ? Boolean(re.subbed) : true),
      dub: pm ? Boolean(pm.dub) : (re ? Boolean(re.dubbed) : false),
    });
  }

  const ttlSec = computeDynamicTtlSec(media, episodes.length);
  if (episodes.length > 0) {
    await setAsync(cacheKey, { episodes, ttlSec }, ttlSec * 1000);
  }

  const viewsMap = await getAnimeViewsMap(id).catch(() => new Map());
  if (viewsMap.size > 0) {
    for (const ep of episodes) {
      if (viewsMap.has(ep.ep_num)) ep.views = viewsMap.get(ep.ep_num);
    }
  }

  return { episodes, ttlSec, cache: "MISS" };
}

async function fetchGotakuAudio(media, id) {
  const title = media?.title?.english || media?.title?.romaji;
  if (!title) return { subCount: 0, dubCount: 0 };
  try {
    const res = await fetchJsonSafe(`https://gotaku.to/api/v1/titles?q=${encodeURIComponent(title)}`, { Referer: "https://gotaku.to/" }, 3500);
    const list = Array.isArray(res?.data) ? res.data : [];
    if (!list.length) return { subCount: 0, dubCount: 0 };
    const clean = normTitle(title);
    const match =
      list.find((x) => Number(x.anilist_id) === Number(id)) ||
      list.find((x) => normTitle(x.name) === clean || normTitle(x.name_romaji) === clean) ||
      list[0];
    return {
      subCount: Number(match?.episodes?.latest_sub) || 0,
      dubCount: Number(match?.episodes?.latest_dub) || 0,
    };
  } catch {
    return { subCount: 0, dubCount: 0 };
  }
}

/**
 * Check Sub / Dub availability for an anime or specific episode via AniPM + ReAnime + Gotaku.
 */
export async function getAudioAvailability(anilistId, epNum = null, env) {
  const id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) {
    return { anilistId, sub: false, dub: false, hasSub: false, hasDub: false, ttlSec: 60 };
  }

  const ep = epNum !== null ? Math.max(1, Number(epNum) || 1) : null;
  const cacheKey = ep ? `og:audio:v2:${id}:${ep}` : `og:audio:v2:${id}:all`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  const tasks = [
    getMedia(id).catch(() => null),
    fetchJsonSafe(`https://anipm.pk/api/anime/ani/${id}`, { Referer: "https://anipm.pk/" }, 4500),
  ];
  if (ep) {
    tasks.push(getFlixCatalog(id, ep, env, 4500));
  }

  const [mediaRes, anipmRes, flixRes] = await Promise.allSettled(tasks);
  const media = mediaRes.status === "fulfilled" ? mediaRes.value : null;
  const anipm = anipmRes.status === "fulfilled" ? anipmRes.value : null;
  const flix = flixRes?.status === "fulfilled" ? flixRes.value : null;

  const status = String(media?.status || anipm?.status || "").toUpperCase();
  const ttlSec = (status === "FINISHED" || status === "CANCELLED") ? THIRTY_DAYS_SEC : 300;

  // AniPM check
  const pmEp = ep && Array.isArray(anipm?.episodes)
    ? anipm.episodes.find((e) => Number(e?.number) === ep)
    : null;
  const anipmSub = ep
    ? (pmEp ? Boolean(pmEp.sub) : (Number(anipm?.subCount) >= ep))
    : ((Number(anipm?.subCount) || 0) > 0 || Boolean(anipm?.episodes?.some((e) => e.sub)));
  const anipmDub = ep
    ? (pmEp ? Boolean(pmEp.dub) : (Number(anipm?.dubCount) >= ep))
    : (Boolean(anipm?.hasDub) || (Number(anipm?.dubCount) || 0) > 0);

  // ReAnime + Gotaku checks (run in parallel)
  const [reanimeCheck, gotakuInfo] = await Promise.all([
    (async () => {
      if (ep && Array.isArray(flix?.servers)) {
        return {
          sub: flix.servers.some((s) => String(s?.dataType || "").toLowerCase() === "sub"),
          dub: flix.servers.some((s) => String(s?.dataType || "").toLowerCase() === "dub"),
        };
      }
      if (!ep && media) {
        const reList = await fetchReanimeEpisodes(media);
        return {
          sub: reList.some((e) => e?.subbed),
          dub: reList.some((e) => e?.dubbed),
        };
      }
      return { sub: false, dub: false };
    })(),
    media ? fetchGotakuAudio(media, id) : Promise.resolve({ subCount: 0, dubCount: 0 }),
  ]);

  const gotakuSub = ep ? gotakuInfo.subCount >= ep : gotakuInfo.subCount > 0;
  const gotakuDub = ep ? gotakuInfo.dubCount >= ep : gotakuInfo.dubCount > 0;

  const sub = anipmSub || reanimeCheck.sub || gotakuSub;
  const dub = anipmDub || reanimeCheck.dub || gotakuDub;

  const payload = ep
    ? {
        anilistId: id,
        episode: ep,
        sub,
        dub,
        sources: {
          anipm: { sub: anipmSub, dub: anipmDub },
          reanime: reanimeCheck,
          gotaku: { sub: gotakuSub, dub: gotakuDub },
        },
        ttlSec,
      }
    : {
        anilistId: id,
        hasSub: sub,
        hasDub: dub,
        subCount: Math.max(Number(anipm?.subCount) || 0, gotakuInfo.subCount),
        dubCount: Math.max(Number(anipm?.dubCount) || 0, gotakuInfo.dubCount),
        ttlSec,
      };

  await setAsync(cacheKey, payload, ttlSec * 1000);
  return payload;
}
