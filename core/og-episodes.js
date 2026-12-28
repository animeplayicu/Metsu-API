import { airingEvents, episodeLifetime, audioLifetime } from "./episode-expiry.js";
import { getFlixCatalog } from "./flix-catalog.js";
import { cachedPartnerSeries, partnerMedia } from "./episode-sync.js";
import { readEpisodes, saveEpisodes, revision, recentFor, singleFlight } from "./episode-store.js";
import { readCatalog } from "./anikoto-store.js";
import { mapShow } from "./aniyan-catalog.js";
import { getMedia } from "./anilist.js";
import { getAsync, setAsync, isFresh } from "./smartcache.js";
import { getAnimeViewsMap } from "./views.js";
import { encodeOgId } from "./og-id.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60; // 2592000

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

async function fetchJsonSafe(url, headers = {}, timeoutMs = 4500) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchReanimeEpisodes(media) {
  const key = "ree-episodes:" + media.id + ":" + revision(media.id);
  return singleFlight(key, async () => {
    const cached = await getAsync(key);
    if (isFresh(cached)) return cached.data;
    const rows = await requestReanimeEpisodes(media);
    if (rows.length) await setAsync(key, rows, 60000);
    return rows;
  });
}

async function requestReanimeEpisodes(media) {
  const titles = [media?.title?.english, media?.title?.romaji, media?.title?.native].filter(Boolean);
  if (!titles.length) return [];

  for (const q of new Set(titles.slice(0, 2))) {
    try {
      const search = await fetchJsonSafe(`https://reanime.cz/api/v1/search?q=${encodeURIComponent(q)}&limit=10`, {}, 4500);
      const list = Array.isArray(search?.data) ? search.data : (Array.isArray(search?.results) ? search.results : []);
      if (!list.length) continue;

      const match = list.find(x => Number(x.anilistId || x.anilist_id) === Number(media.id));
      const slugOrId = match?.anime_id || match?.slug || match?.id;
      if (!slugOrId) continue;

      const epRes = await fetchJsonSafe(`https://reanime.cz/api/v1/anime/${encodeURIComponent(slugOrId)}/episodes?limit=2000`, {}, 5000);
      if (Array.isArray(epRes?.data) && epRes.data.length) {
        return epRes.data;
      }
    } catch {}
  }
  return [];
}

function episodeCatalogEntry(id, malId) {
  try {
    const db = readCatalog();
    return db.aniyan?.[id] || db.by_anilist?.[id] || db.by_mal?.[malId];
  } catch { return null; }
}

function requestYanShow(slug) {
  return fetchJsonSafe("https://aniyan.to/data/anime?slug=" + encodeURIComponent(slug), {}, 2800).catch(() => null);
}

async function yanEpisodes(media, pendingShow) {
  try {
    const saved = episodeCatalogEntry(media.id, media.idMal);
    if (!saved?.slug || !media.idMal) return {};
    const result = await (pendingShow?.slug === saved.slug ? pendingShow.result : requestYanShow(saved.slug));
    for (const show of result?.anime || []) {
      if (show.slug !== saved.slug) continue;
      const mapped = mapShow(show, media.id, media.idMal, media.format);
      if (!mapped) continue;
      for (const c of show.chapters) {
        const ep = mapped.episodes[c.chapter_number];
        if (ep && ep.chapter_id === Number(c.id)) ep.filler = !!Number(c.is_filler);
      }
      return mapped.episodes;
    }
  } catch {}
  return {};
}

export async function getOgEpisodes(anilistId) {
  const id = Number(anilistId);
  if (!Number.isSafeInteger(id) || id <= 0) return { episodes: [], ttlSec: 0 };
  const version = revision(id);
  const result = await singleFlight("episodes:" + id + ":" + version, async () => {
    const cached = readEpisodes(id);
    if (cached?.expiresAt > Date.now()) {
      return { episodes: cached.episodes, expiresAt: cached.expiresAt, complete: cached.complete, cache: "HIT" };
    }
    return loadEpisodes(id, version, cached?.episodes || []);
  });
  const { expiresAt, ...payload } = result;
  const views = await getAnimeViewsMap(id).catch(() => new Map());
  const ttlSec = expiresAt && revision(id) === version ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)) : 0;
  return { ...payload, ttlSec, episodes: result.episodes.map(ep => ({ ...ep, views: views.get(ep.ep_num) ?? 0 })) };
}

function aniPmEpisodes(id) {
  return singleFlight("pm-episodes:" + id, () =>
    fetchJsonSafe("https://anipm.pk/api/anime/ani/" + id, { Referer: "https://anipm.pk/" }).catch(() => null));
}

async function loadEpisodes(id, version, previous) {
  const seriesRequest = partnerMedia(id);
  const zipRequest = fetchJsonSafe("https://api.ani.zip/mappings?anilist_id=" + id).catch(() => null);
  const pmRequest = aniPmEpisodes(id);

  // A local title can start the exact-ID lookup while the metadata requests run.
  // Let the queued singleFlight fetches start before the initial catalog read.
  await Promise.resolve();
  const saved = episodeCatalogEntry(id);
  const known = Number(saved?.anilist_id) === id && Object.keys(saved?.episodes || {}).length > 0;
  const pendingShow = known && saved.slug && saved.mal_id
    ? { slug: saved.slug, result: requestYanShow(saved.slug) } : null;
  const earlyTitle = known && typeof saved.title === "string" ? saved.title.trim() : "";
  const earlyRows = earlyTitle
    ? fetchReanimeEpisodes({ id, title: { english: earlyTitle } }).catch(() => []) : null;
  const series = await seriesRequest;
  const media = series || await getMedia(id).catch(() => null);
  const [anizip, anipm] = await Promise.all([zipRequest, pmRequest]);
  const status = String(media?.status || anipm?.status || "").toUpperCase();
  const recent = new Map(recentFor(id).map(x => [x.epNum, x]));
  if (status === "NOT_YET_RELEASED" && !recent.size) return { episodes: previous, ttlSec: 0 };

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
        if (Number.isFinite(airMs) && airMs > nowMs) continue;
      }
      if (!anizipMap.has(n)) anizipMap.set(n, ep);
    }
  }

  // Index AniPM episodes
  const anipmMap = new Map();
  if (Array.isArray(anipm?.episodes)) {
    for (const ep of anipm.episodes) {
      const n = Number(ep?.number);
      if (Number.isSafeInteger(n) && n >= 1 && !(Date.parse(ep.aired) > nowMs) && !anipmMap.has(n)) anipmMap.set(n, ep);
    }
  }

  for (const ep of series?.episodeList || []) {
    const n = Number(ep.number);
    if (!Number.isSafeInteger(n) || n < 1 || Date.parse(ep.aired) > nowMs) continue;
    const old = anipmMap.get(n);
    anipmMap.set(n, { ...old, title: old?.title || ep.title, thumbnail: old?.thumbnail || ep.thumbnail,
      aired: ep.aired || old?.aired, runtimeSeconds: ep.runtimeSeconds || old?.runtimeSeconds,
      sub: !!(ep.available?.sub || old?.sub), dub: !!(ep.available?.dub || old?.dub) });
  }
  const ongoing = ["RELEASING", "AIRING", "ONGOING"].includes(status);
  const [events, reanimeList, yan, tmdbMap] = await Promise.all([
    ongoing ? airingEvents(id, media) : [],
    earlyRows ? earlyRows.then(rows => {
      if (rows.length || !media) return rows;
      const title = Object.fromEntries(Object.entries(media.title || {}).filter(([, value]) => value !== earlyTitle));
      return Object.keys(title).length ? fetchReanimeEpisodes({ ...media, title }) : [];
    }) : media ? fetchReanimeEpisodes(media) : [],
    media ? yanEpisodes(media, pendingShow) : {},
    anizip?.mappings?.themoviedb_id && [...anipmMap].some(([n,e]) => !e.thumbnail && !anizipMap.get(n)?.image)
      ? fetchTmdbSeasonStills(anizip, anizipMap) : new Map()
  ]);
  const reanimeMap = new Map();
  for (const ep of reanimeList) {
    const n = Number(ep?.episode_number);
    if (Number.isSafeInteger(n) && n > 0 && ep.playable !== false && !(Date.parse(ep.aired) > nowMs)) reanimeMap.set(n, ep);
  }
  const prior = new Map(previous.map(ep => [ep.ep_num, ep]));
  const numbers = new Set([...anizipMap.keys(), ...anipmMap.keys(), ...reanimeMap.keys(),
    ...Object.keys(yan).map(Number), ...recent.keys(), ...prior.keys()]);
  const fallbackArt = anipm?.banner || anipm?.poster
    ? (String(anipm.banner || anipm.poster).startsWith("/") ? `https://anipm.pk${anipm.banner || anipm.poster}` : (anipm.banner || anipm.poster))
    : "";

  const episodes = [];
  for (const n of [...numbers].sort((a,b) => a-b)) {
    const az = anizipMap.get(n);
    const pm = anipmMap.get(n);
    const re = reanimeMap.get(n);
    const tm = tmdbMap.get(n);

    const update = recent.get(n);
    const other = yan[n];
    const old = prior.get(n);
    const verified = pm && re;
    const sub = !!(pm?.sub || re?.subbed || other?.sub || update?.sub || (!verified && !update && old?.sub));
    const dub = !!(pm?.dub || re?.dubbed || other?.dub || update?.dub || (!verified && !update && old?.dub));
    if (!sub && !dub && !old && !re?.playable && !(az && status === "FINISHED")) continue;
    if (status === "FINISHED" && media?.episodes > 0 && n > media.episodes && !old && !update) continue;
    if (old && !pm && !re && !az && !other && !update) { episodes.push(old); continue; }

    const title =
      az?.title?.en ||
      az?.title?.["x-jat"] ||
      tm?.title ||
      pm?.title ||
      re?.title || other?.title || update?.epTitle || old?.title ||
      `Episode ${n}`;

    const desc =
      az?.overview ||
      tm?.desc ||
      re?.description ||
      pm?.description || old?.description ||
      "";

    const still = typeof pm?.thumbnail === "string" ? pm.thumbnail.trim() : "";
    const pmImage = still.startsWith("/") ? "https://anipm.pk" + still : still;
    const art = [re?.thumbnail, update?.still, az?.image, pmImage, tm?.image, old?.img, fallbackArt]
      .filter(x => typeof x === "string" && /^https?:\/\//i.test(x.trim()) && URL.canParse(x));
    const img = art[0] || fallbackArt;

    const airDate = az?.airDate || pm?.aired || re?.aired || old?.airDate || null;
    const airedAt = az?.airDateUtc || airDate || "";
    const runtime = Number(az?.runtime || az?.length || tm?.runtime || Math.round(pm?.runtimeSeconds / 60) || old?.duration || media?.duration) || 24;
    const isFiller = Boolean(re?.is_filler || other?.filler || old?.isFiller);
    const isRecap = Boolean(re?.is_recap ?? old?.isRecap);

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
      sub, dub,
    });
  }

  const complete = !!series && status === "FINISHED" && media?.episodes === episodes.length &&
    episodes.every((e,i) => e.ep_num === i+1 && e.img && e.img !== fallbackArt && (e.sub || e.dub));
  const latest = episodes.reduce((n, e) => e.sub ? Math.max(n, e.ep_num) : n, 0);
  const usable = episodes.length && (anipmMap.size || reanimeMap.size);
  const ttlSec = !usable ? 0 : complete ? THIRTY_DAYS_SEC :
    ongoing ? episodeLifetime(events, latest) : 60;
  const expiresAt = Date.now() + ttlSec * 1000;
  if (ttlSec) saveEpisodes(id, episodes, ttlSec, version, expiresAt, complete);
  return { episodes, expiresAt, complete, cache: ttlSec ? "MISS" : "STALE" };
}

export async function getAudioAvailability(anilistId, epNum = null, env) {
  const id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) {
    return { anilistId, sub: false, dub: false, hasSub: false, hasDub: false, ttlSec: 60 };
  }

  const ep = epNum !== null ? Math.max(1, Number(epNum) || 1) : null;
  const version = revision(id);
  const cacheKey = `og:audio:v6:${id}:${version}:${ep || "all"}`;
  return singleFlight(cacheKey, () => loadAudio(id, ep, version, cacheKey, env));
}

async function loadAudio(id, ep, version, cacheKey, env) {
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) {
    return { ...cached.data, ttlSec: Math.max(0, Math.floor((cached.expiresAt - Date.now()) / 1000)) };
  }

  const cachedSeries = cachedPartnerSeries(id);
  const confirmed = ep && cachedSeries?.episodeList.some(e => Number(e.number) === ep &&
    !(Date.parse(e.aired) > Date.now()) && e.available?.sub === true && e.available?.dub === true);
  const [series, anipm] = await Promise.all([
    cachedSeries || partnerMedia(id),
    confirmed ? null : aniPmEpisodes(id),
  ]);
  const flags = new Map();
  function record(n, sub, dub) {
    n = Number(n);
    if (!Number.isSafeInteger(n) || n < 1) return;
    const old = flags.get(n);
    flags.set(n, { sub: !!(sub || old?.sub), dub: !!(dub || old?.dub) });
  }
  for (const e of series?.episodeList || []) {
    if (!(Date.parse(e.aired) > Date.now())) record(e.number, e.available?.sub, e.available?.dub);
  }
  for (const e of Array.isArray(anipm?.episodes) ? anipm.episodes : []) {
    if (!(Date.parse(e.aired) > Date.now())) record(e.number, e.sub, e.dub);
  }
  const pmFlags = ep ? [flags.get(ep)] : [...flags.values()];
  const anipmSub = pmFlags.some(e => e?.sub);
  const anipmDub = pmFlags.some(e => e?.dub);
  const saved = readEpisodes(id);
  const fresh = saved?.expiresAt > Date.now();
  if (fresh || (!series && !anipm && saved)) {
    for (const e of saved.episodes) record(e.ep_num, e.sub, e.dub);
  }
  const needLookup = ep ? !flags.get(ep)?.sub || !flags.get(ep)?.dub : !fresh;
  const flixLookup = ep && needLookup ? getFlixCatalog(id, ep, env, 4500).catch(() => null) : null;
  const strmLookup = ep && needLookup
    ? fetchJsonSafe(`https://api.strm.cx/v1/availability?anilist_id=${id}&episode_number=${ep}`, { Accept: "application/json" }, 3500).catch(() => null)
    : null;
  const media = series || (needLookup ? await getMedia(id).catch(() => null) : null);
  const reRows = needLookup && media ? await fetchReanimeEpisodes(media) : [];
  let reSubbed = false, reDubbed = false, reKnown = false;
  for (const e of reRows) {
    if (!e || e.playable === false || Date.parse(e.aired) > Date.now()) continue;
    if (ep && Number(e.episode_number) !== ep) continue;
    record(e.episode_number, e.subbed, e.dubbed);
    reSubbed ||= e.subbed === true;
    reDubbed ||= e.dubbed === true;
    reKnown ||= typeof e.dubbed === "boolean";
  }
  for (const r of recentFor(id)) record(r.epNum, r.sub, r.dub);
  const [flix, strm] = await Promise.all([flixLookup, strmLookup]);
  const all = [...flags.values()];
  const reSub = all.filter(e => e.sub).length;
  const reDub = all.filter(e => e.dub).length;
  const types = new Set((Array.isArray(flix?.servers) ? flix.servers : [])
    .map(s => String(s?.dataType || "").toLowerCase().replace(/^s-/, "")));
  const strmTracks = Array.isArray(strm?.tracks) ? strm.tracks.map(t => String(t).toLowerCase()) : [];
  const strmCheck = {
    sub: strmTracks.some(t => t === "ssub" || t === "hsub" || t === "sub"),
    dub: strmTracks.includes("dub"),
  };
  const reanimeCheck = {
    sub: reSubbed || types.has("sub"),
    dub: reDubbed || types.has("dub"),
  };
  const sub = anipmSub || strmCheck.sub || reanimeCheck.sub || !!flags.get(ep)?.sub;
  const dub = anipmDub || strmCheck.dub || reanimeCheck.dub || !!flags.get(ep)?.dub;
  let ttlSec = 0;
  const pmKnown = ep && (series?.episodeList?.some(e => Number(e.number) === ep &&
    !(Date.parse(e.aired) > Date.now()) && typeof e.available?.dub === "boolean") ||
    (Array.isArray(anipm?.episodes) && anipm.episodes.some(e => Number(e.number) === ep &&
      !(Date.parse(e.aired) > Date.now()) && typeof e.dub === "boolean")));
  const dubKnown = dub || Boolean((pmKnown || strm?.available) && (reKnown || types.has("sub") || strmCheck.sub));
  if ((sub || dub) && (series || anipm || flix || strm?.available || fresh || reRows.length)) {
    const status = String(media?.status || anipm?.status || "").toUpperCase();
    if (status === "FINISHED") ttlSec = 7 * 86400;
    else if (["RELEASING", "ONGOING", "AIRING"].includes(status)) {
      ttlSec = await audioLifetime(id, media, flags);
    } else ttlSec = 300;
    if (ep && (!sub || !dub)) ttlSec = Math.min(ttlSec, dubKnown ? 300 : 30);
    if (revision(id) !== version) ttlSec = 0;
  }

  const payload = ep
    ? {
        anilistId: id,
        episode: ep,
        dubKnown,
        sub,
        dub,
        sources: {
          anipm: { sub: anipmSub, dub: anipmDub },
          strmcx: strmCheck,
          reanime: reanimeCheck,
        },
        ttlSec,
      }
    : {
        anilistId: id,
        hasSub: sub,
        hasDub: dub,
        subCount: reSub,
        dubCount: reDub,
        ttlSec,
      };

  if (ttlSec) await setAsync(cacheKey, payload, ttlSec * 1000);
  return payload;
}
