import { playbackAttempt } from "./playback-health.js";
import { readCard, revision, singleFlight } from "./episode-store.js";
import { recentTtl, partnerTitle } from "./episode-sync.js";
import { getFlixCatalog } from "./flix-catalog.js";
import aniyanHandler from "../providers/aniyan.js";
/**
 * OG Animetsu Compatibility Routes for Metsu-API
 * - GET /api/anime/servers/:id/:ep   (Dynamic RELEASING vs FINISHED ordering)
 * - GET /api/anime/oppai/:id/:ep     (Unified normalized stream + subtitles + skips)
 * - GET /api/anime/dl/:id/:ep        (Pahe + ReAnime FlixCloud /d/ downloads, 1-month CDN cache)
 * - GET /downloads/:id/:ep           (Alias with ?audio=sub|dub)
 * - GET /downloads/:id/:audio/:ep    (RESTful alias)
 */
import { getMedia } from "./anilist.js";
import { getEpisodeDownloads, ONE_MONTH_SEC } from "./downloads.js";
import { getOgEpisodes, getAudioAvailability } from "./og-episodes.js";
import { handleEpisodeViews } from "./views.js";
import { resolveAnilistId } from "./og-id.js";
import {
  FILTER_ENUMS,
  THIRTY_DAYS_SEC,
  getHomeResult,
  getOgAnimeInfo,
  getOgRecent,
  getOgSearch,
  getOgSchedule,
  getOgRandom,
} from "./og-catalog.js";
import proxyHandler from "../proxy/_worker.js";
import anikotoHandler from "../providers/anikoto.js";
import reanimeHandler from "../providers/reanime.js";
import animeggHandler from "../providers/animegg.js";
import anipmbetaHandler from "../providers/anipmbeta.js";
import flicxHandler from "../providers/flicx.js";
import strmcxHandler from "../providers/strmcx.js";
import anipmHandler from "../providers/anipm.js";
import { getAsync, setAsync, isFresh, WATCH_TTL } from "./smartcache.js";
import { watchLifetime, watchEdgeSeconds } from "./watch-cache.js";

const SERVER_META = {
  aniyan: { id: "aniyan", name: "AniYan", tip: "Multi Quality" },
  meg:    { id: "meg",    name: "meg",    tip: "Multi Quality" },
  bee:    { id: "bee",    name: "bee",    tip: "Soft Sub, Multi Quality" },
  ree:   { id: "ree",     name: "ree",   tip: "Soft Sub, Fast, Multi Quality" },
  sun:   { id: "sun",     name: "sun",   tip: "Soft Sub, Multi Quality, Fast" },
  gg:    { id: "animegg", name: "gg",    tip: "Hard Sub, Multi Quality" },
  kite:  { id: "kite",    name: "kite",  tip: "Soft Sub, Fast, Multi Quality" },
  pam:   { id: "pam",     name: "pam",   tip: "Soft Sub, Multi Quality" },
  cloud: { id: "cloud",   name: "cloud", tip: "Embed Player, Soft Sub, DL" },
};

const ORDER_RELEASING = ["kite", "ree", "pam", "sun", "gg", "cloud"];
const ORDER_FINISHED  = ["kite", "sun", "pam", "ree", "gg", "cloud"];

function normalizeServerKey(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (!s || s === "auto" || s === "default") return "auto";
  if (s === "meg" || s === "aniyan") return "meg";
  if (s === "bee" || s === "anikoto") return "bee";
  if (s === "ree" || s === "reanime") return "ree";
  if (s === "sun" || s === "strmcx") return "sun";
  if (s === "gg" || s === "animegg") return "gg";
  if (s === "kite" || s === "anipmbeta") return "kite";
  if (s === "pam" || s === "pum" || s === "anipm" || s === "pm") return "pam";
  if (s === "cloud" || s === "flixcloud") return "cloud";
  return s;
}

function buildInternalRequest(baseUrl, pathname) {
  const u = new URL(baseUrl);
  u.pathname = pathname;
  u.search = "";
  return new Request(u.toString(), {
    method: "GET",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Origin": "https://animetsu.site",
      "Referer": "https://animetsu.site/",
    },
  });
}

function absUrl(u, origin) {
  if (!u || typeof u !== "string") return "";
  if (u.startsWith("/")) return `${origin}${u}`;
  if (u.startsWith("http://api.animetsu.site")) return u.replace(/^http:\/\//i, "https://");
  return u;
}

function normalizeSubs(rawSubs, origin, referer = "https://reanime.cz/") {
  if (!Array.isArray(rawSubs)) return [];
  const mapped = rawSubs
    .filter((s) => s && s.kind !== "thumbnails" && (s.url || s.file || s.proxied_url))
    .map((s) => {
      let u = absUrl(s.proxied_url || s.url || s.file || "", origin);
      if (u && /^https?:\/\//i.test(u) && !u.includes("/proxy?")) {
        u = `${origin}/proxy?url=${encodeURIComponent(u)}&ref=${encodeURIComponent(referer)}&vtt=1`;
      } else if (u && u.includes("/proxy?") && !u.includes("vtt=1")) {
        u = `${u}&vtt=1`;
      }
      const label = s.label || s.name || s.lang || "English";
      return {
        url: u,
        label,
        lang: s.lang || s.srclang || label,
        default: false,
        _isEng: label.toLowerCase().includes("eng") || String(s.lang || "").toLowerCase().startsWith("en"),
        _isForced: label.toLowerCase().includes("forced") || label.toLowerCase().includes("sign"),
      };
    })
    .filter((s) => !!s.url);

  let defaultIdx = mapped.findIndex((s) => s._isEng && !s._isForced);
  if (defaultIdx === -1) defaultIdx = mapped.findIndex((s) => s._isEng);
  if (defaultIdx === -1 && mapped.length > 0) defaultIdx = 0;

  return mapped.map(({ _isEng, _isForced, ...rest }, idx) => ({
    ...rest,
    default: idx === defaultIdx,
  }));
}

function normalizeSkips(data) {
  const intro = (data?.intro && data.intro.start != null)
    ? data.intro
    : (data?.intro_start != null ? { start: data.intro_start, end: data.intro_end } : (data?.streams?.[0]?.intro || null));
  const outro = (data?.outro && data.outro.start != null)
    ? data.outro
    : (data?.outro_start != null ? { start: data.outro_start, end: data.outro_end } : (data?.streams?.[0]?.outro || null));
  if (!intro && !outro) return { skips: null, intro: null, outro: null };
  return { skips: { intro, outro }, intro, outro };
}

export async function serverStatus(id, lookup = partnerTitle, backup = getMedia) {
  const key = "server-status:v2:" + id + ":" + revision(id);
  return singleFlight(key, async () => {
    const card = readCard(id);
    if (card?.status && card._statusConfirmed !== false) return card.status.toUpperCase();
    const hit = await getAsync(key);
    if (isFresh(hit)) return hit.data;
    const media = await lookup(id).catch(() => null);
    const resolved = media?.status && media._statusConfirmed !== false
      ? media : await backup(id).catch(() => null);
    if (!resolved?.status || resolved._statusConfirmed === false) return "";
    const status = resolved.status.toUpperCase();
    await setAsync(key, status, 900000);
    return status;
  });
}

const failureStage = Symbol("failureStage");
function providerError(stage, status, upstream) {
  return Object.assign(new Error(stage), { [failureStage]: stage, status, upstream });
}

function classifyFailure(message) {
  const text = typeof message === "string" ? message : "";
  if (/timeout|timed out|aborted/i.test(text)) return "timeout";
  if (/no validated HLS|no playable|playlist|segment/i.test(text)) return "validation";
  if (/mapping|resolve AniList|anime not found|title candidates/i.test(text)) return "mapping";
  if (/audio unavailable|episode .*not found/i.test(text)) return "episode";
  if (/catalog|no matching server/i.test(text)) return "catalog";
  if (/invalid json|invalid source/i.test(text)) return "schema";
  if (/no hls source/i.test(text)) return "no-hls";
  if (/HTTP [45]\d\d/.test(text)) return "upstream";
  return "provider";
}

async function resolveSingleProvider(key, id, ep, audio, requestUrl, env) {
  const origin = new URL(requestUrl).origin.replace(/^http:\/\/api\.animetsu\.site/i, "https://api.animetsu.site");
  const effectiveOrigin = origin.includes("localhost") ? origin : "https://api.animetsu.site";

  if (key === "cloud") {
    const data = await getFlixCatalog(id, ep, env);
    const servers = Array.isArray(data?.servers) ? data.servers : [];
    const playable = servers.filter(s => s?.dataLink);
    const track = s => String(s.dataType || "").trim().toLowerCase();
    const byAudio = playable.filter(s => track(s) === audio);
    const chosen = byAudio.find(s => s.serverName === "HD-1") || byAudio[0] ||
      (audio === "sub" ? playable.find(s => !track(s)) : null);
    if (!chosen?.dataLink) throw providerError("catalog");
    const u = new URL(chosen.dataLink);
    if (!u.searchParams.has("v")) u.searchParams.set("v", "2");
    if (audio === "dub") u.searchParams.set("a", "1");
    else u.searchParams.delete("a");
    return {
      headers: { Referer: "https://flixcloud.cc/" },
      sources: [{ url: u.toString(), type: "iframe", quality: "1080p" }],
      subtitles: [],
      subs: [],
      skips: null,
      intro: null,
      outro: null,
      server: "cloud",
    };
  }

  let res;
  if (key === "meg" || key === "aniyan") {
    res = await aniyanHandler.fetch(buildInternalRequest(requestUrl, `/watch/aniyan/${id}/${audio}/aniyan-${ep}`), env);
  } else if (key === "bee") {
    res = await anikotoHandler.fetch(buildInternalRequest(requestUrl, `/watch/anikoto/${id}/${audio}/anikoto-${ep}`), env);
  } else if (key === "ree") {
    res = await reanimeHandler.fetch(buildInternalRequest(requestUrl, `/watch/${id}/${audio}/${ep}`), env);
  } else if (key === "sun") {
    res = await strmcxHandler.fetch(buildInternalRequest(requestUrl, `/watch/strmcx/${id}/${audio}/strmcx-${ep}`), env);
  } else if (key === "gg") {
    res = await animeggHandler.fetch(buildInternalRequest(requestUrl, `/watch/animegg/${id}/${audio}/animegg-${ep}`), env);
  } else if (key === "kite") {
    res = await flicxHandler.fetch(buildInternalRequest(requestUrl, `/watch/flicx/${id}/${audio}/flicx-${ep}`));
  } else if (key === "pam") {
    res = await anipmHandler.fetch(buildInternalRequest(requestUrl, `/watch/anipm/${id}/${audio}/anipm-${ep}`), env);
  } else {
    return null;
  }

  if (!res) throw providerError("missing-response");
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) {
    const message = typeof data?.error === "string" ? data.error : "";
    const upstream = Number(message.match(/HTTP ([45]\d\d)\b/)?.[1]) || undefined;
    throw providerError(!data && res.ok ? "schema" : classifyFailure(message), res.status, upstream);
  }

  const isMp4 = key === "gg";
  const streamCandidates = Array.isArray(data.streams) ? data.streams : [];
  let sources = [];

  if (isMp4) {
    sources = streamCandidates
      .filter((s) => s.type === "mp4" && (s.proxied_url || s.url))
      .map((s) => ({
        url: absUrl(s.proxied_url || s.url, effectiveOrigin),
        quality: s.quality || "720p",
        type: "video/mp4",
        old_hls: false,
      }));
    if (!sources.length && (data.proxied_stream_url || data.stream_url)) {
      sources = [{
        url: absUrl(data.proxied_stream_url || data.stream_url, effectiveOrigin),
        quality: "720p",
        type: "video/mp4",
        old_hls: false,
      }];
    }
  } else {
    let primaryUrl = absUrl(
      data.proxied_stream_url || data.stream_url || streamCandidates[0]?.proxied_url || streamCandidates[0]?.url || "",
      effectiveOrigin
    );
    if (primaryUrl) {
      if (!primaryUrl.toLowerCase().includes("m3u8")) {
        primaryUrl += (primaryUrl.includes("?") ? "&" : "?") + "ext=.m3u8";
      }
      sources = [{
        url: primaryUrl,
        quality: streamCandidates[0]?.quality || "1080p",
        type: "video/mpegurl",
        old_hls: true,
      }];
    }
  }

  if (!sources.length) throw providerError("empty-sources");

  const refererMap = {
    bee: "https://megaplay.buzz/",
    ree: "https://reanime.cz/",
    sun: "https://strm.cx/",
    gg: "https://www.animegg.org/",
    kite: "https://fli.cx/",
    pam: "https://embed.settlar.io/",
  };
  const subRef = data.referer || refererMap[key] || "https://animetsu.site/";
  const subs = normalizeSubs(data.subtitles || data.tracks || streamCandidates[0]?.subtitles, effectiveOrigin, subRef);
  const { skips, intro, outro } = normalizeSkips(data);

  return {
    headers: { Referer: data.referer || refererMap[key] || "https://animetsu.site/" },
    sources,
    subtitles: subs,
    subs,
    skips,
    intro,
    outro,
    server: SERVER_META[key]?.id || key,
  };
}

function cdnCacheHeaders(edgeSec, browserSec = 300, swrSec = 600) {
  const b = Math.min(browserSec, edgeSec);
  const edgeVal = swrSec > 0
    ? `public, max-age=${edgeSec}, stale-while-revalidate=${swrSec}`
    : `public, max-age=${edgeSec}`;
  return {
    "Cache-Control": `public, max-age=${b}, s-maxage=${edgeSec}, stale-while-revalidate=${swrSec}`,
    "CDN-Cache-Control": edgeVal,
    "Cloudflare-CDN-Cache-Control": edgeVal,
  };
}

function watchResponse(data, remaining) {
  const seconds = watchEdgeSeconds(data.server, remaining);
  return jsonWithHeaders(data, 200, seconds ? cdnCacheHeaders(seconds, 30, 0) : { "Cache-Control": "no-store" }, 0);
}

function jsonWithHeaders(data, status = 200, extraHeaders = {}, indent = 2) {
  return new Response(JSON.stringify(data, null, indent), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders,
    },
  });
}

// Optional compact responses omit only identical aliases. Keep legacy clients unchanged.
export function compactEpisode(ep) {
  const row = { ...ep };
  if (ep.number === ep.ep_num) delete row.number;
  if (ep.title === ep.name) delete row.title;
  if (ep.image === ep.img) delete row.image;
  if (ep.description === ep.desc) delete row.description;
  if (ep.duration === ep.runtime) delete row.duration;
  if (ep.isFiller === ep.is_filler) delete row.isFiller;
  return row;
}

export async function handleOgRoutes(request, env, rawPath, url) {
  // Support both /api/* and OG /v2/api/* prefixes seamlessly
  const path = rawPath.replace(/^\/v2(?=\/api\/)/, "");

  // 0a. Filter enums (30-day CDN cache)
  const enumKey = path.match(/^\/api\/(?:anime\/)?(genres|formats|statuses|seasons|sorts)\/?$/)?.[1];
  if (enumKey && FILTER_ENUMS[enumKey]) {
    return jsonWithHeaders(FILTER_ENUMS[enumKey], 200, cdnCacheHeaders(THIRTY_DAYS_SEC, 86400, 86400));
  }

  // 0b. Proxy aliases (/api/proxy/hls, /api/proxy/subtitle -> /proxy)
  if (path === "/api/proxy/hls" || path === "/api/proxy/subtitle") {
    const proxiedUrl = new URL(request.url);
    proxiedUrl.pathname = "/proxy";
    return proxyHandler.fetch(new Request(proxiedUrl.toString(), { method: request.method, headers: request.headers }), env);
  }

  // 0c. Home & Rails
  const railMap = {
    "/api/trending": "trending",
    "/api/season": "seasonal",
    "/api/popular": "popular",
    "/api/top-rated": "top",
    "/api/upcoming": "upcoming",
  };
  if (railMap[path] || path === "/api/anime/home" || path === "/api/home" || path === "/home") {
    const { home, ttl, source } = await getHomeResult();
    if (!home) return jsonWithHeaders({ error: "Home temporarily unavailable" }, 503,
      { "Cache-Control": "no-store", "Retry-After": String(ttl) });
    return jsonWithHeaders(railMap[path] ? home[railMap[path]] : home, 200, {
      ...cdnCacheHeaders(source === "anilist" ? Math.min(ttl, 86400) : Math.min(ttl, 300), 300, 60),
      "X-Home-Source": source
    }, 0);
  }

  // 0d. Recent Infinite Episodes
  if (path === "/api/anime/recent" || path === "/api/recent" || path === "/recent") {
    const page = url.searchParams.get("page") || 1;
    const perPage = url.searchParams.get("per_page") || url.searchParams.get("limit") || 12;
    const recent = await getOgRecent(page, perPage);
    if (!recent) return jsonWithHeaders({ error: "Recent history temporarily unavailable" }, 503,
      { "Cache-Control": "no-store", "Retry-After": "30" });
    const seconds = recentTtl();
    return jsonWithHeaders(recent, 200, !recent._incomplete && recent.results?.length && seconds
      ? cdnCacheHeaders(300, 30, 0)
      : { "Cache-Control": "no-store" }
    );
  }

  // 0e. Search & Browse
  if (path === "/api/anime/search" || path === "/api/search" || path === "/search" || path === "/api/anime/browse" || path === "/api/browse") {
    const search = await getOgSearch({
      query: url.searchParams.get("query") || url.searchParams.get("q") || "",
      page: url.searchParams.get("page") || 1,
      per_page: url.searchParams.get("per_page") || url.searchParams.get("limit") || 20,
      sort: url.searchParams.get("sort") || "POPULARITY_DESC",
      season: url.searchParams.get("season") || "",
      year: url.searchParams.get("year") || "",
      status: url.searchParams.get("status") || "",
      genres: url.searchParams.get("genres") || url.searchParams.get("genre") || "",
      format: url.searchParams.get("format") || "",
      tags: url.searchParams.get("tags") || "",
      country: url.searchParams.get("country") || "",
      source: url.searchParams.get("source") || "",
    });
    if (!search) return jsonWithHeaders({ error: "Search temporarily unavailable" }, 503, { "Cache-Control": "no-store" });
    if (search._incomplete) return jsonWithHeaders(search, 200, { "Cache-Control": "no-store" });
    const ttl = !search.results.length ? 60 : search._partial ? 300 : (url.searchParams.get("query") || url.searchParams.get("q")) ? 1800 : 300;
    return jsonWithHeaders(search, 200, cdnCacheHeaders(ttl, 60, 0));
  }

  // 0f. Schedule & Random
  if (path === "/api/anime/schedule" || path === "/api/schedule" || path === "/schedule") {
    const schedule = await getOgSchedule(url.searchParams.get("date"));
    return jsonWithHeaders(schedule, 200, schedule.length ? cdnCacheHeaders(900, 60, 0) : { "Cache-Control": "no-store" });
  }

  if (path === "/api/anime/random" || path === "/api/random" || path === "/random") {
    const picked = await getOgRandom();
    return jsonWithHeaders(picked, 200, { "Cache-Control": "no-store" });
  }

  // 0g. Anime Info: /api/anime/info/:id or /api/anime/:id
  let m =
    path.match(/^\/(?:api\/anime\/)?info\/([0-9a-fA-F]{24}|\d+)\/?$/) ||
    path.match(/^\/api\/anime\/([0-9a-fA-F]{24}|\d+)\/?$/);
  if (m) {
    const id = resolveAnilistId(m[1]);
    if (!id) return jsonWithHeaders({ error: "Invalid anime ID" }, 404, { "Cache-Control": "no-store" });
    const { info, ttlSec } = await getOgAnimeInfo(id);
    if (!info) return jsonWithHeaders({ error: "Anime not found" }, 404, { "Cache-Control": "no-store" });
    const finished = info.status === "FINISHED";
    return jsonWithHeaders(info, 200, cdnCacheHeaders(Math.min(ttlSec, finished ? THIRTY_DAYS_SEC : (info.status === "CANCELLED" ? 86400 : 3600)), finished ? 3600 : 30, 0));
  }

  // 0h. /api/anime/eps/:id or /api/anime/:id/episodes
  m =
    path.match(/^\/(?:api\/anime\/)?eps\/([0-9a-fA-F]{24}|\d+)\/?$/) ||
    path.match(/^\/api\/anime\/([0-9a-fA-F]{24}|\d+)\/episodes\/?$/);
  if (m) {
    const id = resolveAnilistId(m[1]);
    if (!id) return jsonWithHeaders({ error: "Invalid anime ID" }, 404, { "Cache-Control": "no-store" });
    const { episodes, ttlSec, complete } = await getOgEpisodes(id);
    // Use the remaining Smart Cache lifetime so an edge fill cannot restart the countdown.
    const cacheHeaders = episodes.length && ttlSec
      ? cdnCacheHeaders(complete ? ttlSec : Math.min(120, ttlSec), 30, 0)
      : { "Cache-Control": "no-store" };
    const rows = url.searchParams.get("compact") === "1" ? episodes.map(compactEpisode) : episodes;
    return jsonWithHeaders(rows, 200, cacheHeaders, 0);
  }

  // 0h-2. Sub/Dub Availability: /api/anime/audio/:id(/:ep) or /api/anime/subdub/:id(/:ep)
  m = path.match(/^\/(?:api\/anime\/)?(?:audio|subdub)\/([0-9a-fA-F]{24}|\d+)(?:\/(\d+))?\/?$/);
  if (m) {
    const id = resolveAnilistId(m[1]);
    const ep = m[2];
    if (!id) return jsonWithHeaders({ error: "Invalid anime ID" }, 404, { "Cache-Control": "no-store" });
    const data = await getAudioAvailability(id, ep || null, env);
    const { ttlSec, ...body } = data;
    return jsonWithHeaders(body, 200, ttlSec ? cdnCacheHeaders(ttlSec, 30, 0) : { "Cache-Control": "no-store" });
  }

  // 0i. Episode Views: GET/POST /api/anime/views/:id/:ep
  m = path.match(/^\/(?:api\/anime\/)?views\/([0-9a-fA-F]{24}|\d+)\/(\d+)\/?$/);
  if (m) {
    const id = resolveAnilistId(m[1]);
    const ep = m[2];
    if (!id) return jsonWithHeaders({ error: "Invalid anime ID" }, 404, { "Cache-Control": "no-store" });
    const isPost = request.method === "POST";
    const forceHit = url.searchParams.get("hit") === "1";
    const noCount = url.searchParams.get("nocount") === "1";
    const shouldIncrement = (isPost || forceHit) && !noCount;
    const res = await handleEpisodeViews(id, ep, shouldIncrement);
    return jsonWithHeaders(res, 200, shouldIncrement
      ? { "Cache-Control": "no-store" }
      : { "Cache-Control": "public, max-age=30, s-maxage=60" }
    );
  }

  // 1. /api/anime/servers/:id/:ep or /servers/:id/:ep
  m = path.match(/^\/(?:api\/anime\/)?servers\/([0-9a-fA-F]{24}|\d+)(?:\/(\d+))?\/?$/);
  if (m) {
    const id = resolveAnilistId(m[1]);
    if (!id) return jsonWithHeaders({ error: "Invalid anime ID" }, 404, { "Cache-Control": "no-store" });
    const status = await serverStatus(id);
    const isFinished = status === "FINISHED" || status === "CANCELLED";
    const order = isFinished ? ORDER_FINISHED : ORDER_RELEASING;
    const servers = order.map((key, idx) => ({
      ...SERVER_META[key],
      default: idx === 0,
    }));
    const cacheHeaders = status
      ? cdnCacheHeaders(900, 300, 600)
      : { "Cache-Control": "no-store" };
    return jsonWithHeaders(servers, 200, cacheHeaders);
  }

  // 2. /api/anime/oppai/:id/:ep or /oppai/:id/:ep or /api/anime/:id/watch/:ep or /api/watch?id=...&ep=...
  m =
    path.match(/^\/(?:api\/anime\/)?oppai\/([0-9a-fA-F]{24}|\d+)\/(\d+)\/?$/) ||
    path.match(/^\/api\/anime\/([0-9a-fA-F]{24}|\d+)\/watch\/(\d+)\/?$/);
  if (!m && path === "/api/watch" && url.searchParams.get("id")) {
    m = [path, url.searchParams.get("id"), url.searchParams.get("ep") || "1"];
  }
  if (m) {
    const id = resolveAnilistId(m[1]);
    const ep = m[2];
    if (!id) return jsonWithHeaders({ error: "Invalid anime ID" }, 404, { "Cache-Control": "no-store" });
    const audio = (url.searchParams.get("source_type") || url.searchParams.get("audio") || "sub").toLowerCase() === "dub" ? "dub" : "sub";
    const reqServer = normalizeServerKey(url.searchParams.get("server") || url.searchParams.get("s") || "auto");

    let order;
    if (reqServer === "auto") {
      const status = await serverStatus(id);
      const isFinished = status === "FINISHED" || status === "CANCELLED";
      order = isFinished ? ORDER_FINISHED : ORDER_RELEASING;
    } else {
      order = [reqServer];
    }

    if (reqServer !== "auto" && !Object.hasOwn(SERVER_META, reqServer)) {
      return jsonWithHeaders({ error: "Unknown server", sources: [] }, 404, { "Cache-Control": "no-store" });
    }
    const version = reqServer === "auto" ? "v10" : reqServer === "ree" ? "v4" : "v2";
    const cacheKey = `og:oppai:bounded:${version}:${url.origin}:${id}:${ep}:${audio}:${reqServer}`;
    const cached = await getAsync(cacheKey);
    const isStalePam = reqServer === "pam" && !String(cached?.data?.sources?.[0]?.url || "").includes("m3u8");
    const isStaleRee = reqServer === "ree" && !String(cached?.data?.sources?.[0]?.url || "").includes("pref_audio=");
    if (cached && cached.data?.server !== "bee" && isFresh(cached) && !isStalePam && !isStaleRee && reqServer !== "meg" && !["meg", "aniyan"].includes(cached.data.server)) {
      return watchResponse(cached.data, cached.expiresAt - Date.now());
    }

    for (const key of order) {
      const started = Date.now();
      try {
        const attempt = playbackAttempt(key, [id, ep, audio, url.origin], reqServer === "auto",
          () => resolveSingleProvider(key, id, ep, audio, request.url, env));
        if (attempt === null) continue;
        const result = await attempt;
        if (result && result.sources?.length) {
          if ((reqServer === "auto" && key !== order[0]) || key === "bee" || key === "meg" || key === "aniyan") return jsonWithHeaders(result, 200, { "Cache-Control": "no-store" });
          const ttl = watchLifetime(result, key === "ree" ? 60_000 : WATCH_TTL);
          const until = Date.now() + ttl;
          if (ttl > 0) await setAsync(cacheKey, result, ttl);
          return watchResponse(result, until - Date.now());
        }
        throw providerError("empty-sources");
      } catch (error) {
        const stage = error?.name === "TimeoutError" || error?.name === "AbortError"
          ? "timeout" : error?.[failureStage] || classifyFailure(error?.message);
        console.warn("[provider-failure]", JSON.stringify({
          server: key, id, episode: Number(ep), audio, stage,
          status: Number(error?.status) || undefined, upstream: Number(error?.upstream) || undefined,
          elapsedMs: Date.now() - started
        }));
      }
    }

    return jsonWithHeaders({
      headers: {},
      sources: [],
      subtitles: [],
      error: `No ${audio} source found`,
    }, 200, { "Cache-Control": "no-store" });
  }

  // 3. /api/anime/dl/:id/:ep | /downloads/:id/:ep | /downloads/:id/:audio/:ep
  m =
    path.match(/^\/(?:api\/anime\/)?(?:dl|downloads)\/([0-9a-fA-F]{24}|\d+)\/(sub|dub)\/(\d+)\/?$/i) ||
    path.match(/^\/(?:api\/anime\/)?(?:dl|downloads)\/([0-9a-fA-F]{24}|\d+)\/(\d+)\/?$/i);
  if (m) {
    const isWithAudio = m.length === 4;
    const id = resolveAnilistId(m[1]);
    if (!id) return jsonWithHeaders({ error: "Invalid anime ID" }, 404, { "Cache-Control": "no-store" });
    const audio = isWithAudio ? m[2].toLowerCase() : (url.searchParams.get("source_type") || url.searchParams.get("audio") || "sub").toLowerCase();
    const ep = isWithAudio ? m[3] : m[2];

    const data = await getEpisodeDownloads(id, ep, audio, env);
    const hasLinks = Array.isArray(data.downloads) && data.downloads.length > 0;
    const cacheHeaders = hasLinks
      ? {
          "Cache-Control": `public, max-age=3600, s-maxage=${ONE_MONTH_SEC}, stale-while-revalidate=86400`,
          "CDN-Cache-Control": `public, max-age=${ONE_MONTH_SEC}`,
          "Cloudflare-CDN-Cache-Control": `public, max-age=${ONE_MONTH_SEC}`,
        }
      : { "Cache-Control": "no-store" };

    return jsonWithHeaders(data, 200, cacheHeaders);
  }

  return null;
}
