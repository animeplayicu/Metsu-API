import { catalogResponse } from "../core/flix-catalog.js";
import { selectHls } from "./reanime-sources.js";
const __name = (fn, _) => fn;
import { getMedia } from '../core/anilist.js';
import { extractFlixcloud } from "../extractors/index.js";
import { buildTitleSearchQueries, buildTitles } from '../core/new-provider-utils.js';
import { get as cacheGet, set as cacheSet, isFresh as cacheIsFresh, SHOW_IDENTITY_TTL } from '../core/smartcache.js';
import proxyHandler, { signProxyUrl } from '../proxy/_worker.js';
import { createStreamCheck } from './reanime-check.js';

var BASE = "https://reanime.bz";
var REANIME_DOMAINS = ["https://reanime.bz", "https://reanime.cz"];
var FLIX = "https://flixcloud.cc";
var ANIZIP2 = "https://api.ani.zip/mappings";
var UA5 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
var H = { "User-Agent": UA5, Accept: "application/json, */*" };

const ANIVEXA_RELAY = "https://anivexa-proxy.apiplay.workers.dev/";

async function fetchWithRelayFallback(url, options = {}) {
  const signal = options.signal || AbortSignal.timeout(7000);
  const headers = options.headers || H;
  let lastErr = null;
  try {
    const res = await fetch(url, { ...options, headers, signal });
    if (res.ok || res.status === 404) return res;
    lastErr = new Error(`HTTP ${res.status} (${url})`);
  } catch (err) {
    lastErr = err;
  }
  try {
    const relayUrl = new URL(ANIVEXA_RELAY);
    relayUrl.searchParams.set("url", url);
    if (headers?.Referer || headers?.referer) {
      relayUrl.searchParams.set("ref", headers.Referer || headers.referer);
    }
    const relayRes = await fetch(relayUrl.toString(), {
      method: options.method || "GET",
      headers: { "User-Agent": UA5, Accept: headers?.Accept || "*/*" },
      signal: AbortSignal.timeout(8000),
    });
    if (relayRes.ok || relayRes.status < 500) return relayRes;
  } catch (relayErr) {
    lastErr = relayErr;
  }
  throw lastErr || new Error(`Fetch failed for ${url}`);
}

async function reanimeFetch(path, options = {}) {
  let lastErr = null;
  for (const domain of REANIME_DOMAINS) {
    try {
      const res = await fetch(`${domain}${path}`, {
        ...options,
        headers: options.headers || H,
        signal: options.signal || AbortSignal.timeout(7000),
      });
      if (res.ok || res.status < 500) return res;
      lastErr = new Error(`Reanime HTTP ${res.status} (${domain})`);
    } catch (err) {
      lastErr = err;
    }
  }
  for (const domain of REANIME_DOMAINS) {
    try {
      return await fetchWithRelayFallback(`${domain}${path}`, options);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("All Reanime domains failed");
}

async function searchReanime(query, genre = null) {
  const params = new URLSearchParams({ q: query, limit: 10 });
  if (genre) params.set("genre", genre);
  const data = await reanimeFetch(`/api/v1/search?${params}`).then(async (r) => {
    const _raw = await r.text();
    if (!r.ok) { const _e = new Error(`reanime search ${r.status}`); _e.rawBody = _raw; throw _e; }
    try { return JSON.parse(_raw); } catch (_pe) { _pe.rawBody = _raw; throw _pe; }
  });
  return Array.isArray(data?.results) ? data.results : [];
}
__name(searchReanime, "searchReanime");
async function fetchAnimeDetail(animeId) {
  const res = await reanimeFetch(`/api/v1/anime/${animeId}`);
  if (!res.ok) return null;
  return res.json().catch(() => null);
}
__name(fetchAnimeDetail, "fetchAnimeDetail");
// Extract AniList ID embedded in AniList CDN cover image URLs.
// e.g. https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx16498-xxxx.jpg → 16498
function extractAnilistIdFromCover(coverImage) {
  const urls = [coverImage?.extra_large, coverImage?.large, coverImage?.medium].filter(Boolean);
  for (const url of urls) {
    const m = url.match(/anilist\.co\/.*\/bx(\d+)-/);
    if (m) return Number(m[1]);
  }
  return null;
}
__name(extractAnilistIdFromCover, "extractAnilistIdFromCover");
async function resolveSeries(anilistId, ctx = {}) {
  const cacheKey = `np:match2:reanime:${anilistId}`;
  const cached = cacheGet(cacheKey);
  if (cacheIsFresh(cached)) return cached.data;

  const media = ctx.media ?? await getMedia(anilistId);
  const malId = media?.idMal ?? null;
  const queries = buildTitleSearchQueries(buildTitles(media, ctx.anizip), 16);
  const searchRequests = queries.map((query) => searchReanime(query));
  if (media?.genres?.includes("Hentai")) {
    searchRequests.push(...queries.map((query) => searchReanime(query, "Hentai")));
  }

  const candidates = new Map();
  await Promise.all(searchRequests.map(async (request) => {
    for (const r of await request.catch(() => [])) {
      if (r?.anime_id && !candidates.has(r.anime_id)) candidates.set(r.anime_id, r);
    }
  }));

  // Fast pass: AniList CDN cover URLs embed the AniList ID as bx{id}-*.
  // If a candidate's cover image already confirms our ID we can skip detail fetches entirely.
  for (const [id, r] of candidates) {
    const coverId = extractAnilistIdFromCover(r.cover_image);
    if (coverId && coverId === Number(anilistId)) {
      const data = {
        animeId: id,
        title: r.title?.english || r.title?.romaji || id,
        anilistId: Number(anilistId),
        malId: null,
        subbed: Number.isFinite(r.subbed) ? r.subbed : null,
        dubbed: Number.isFinite(r.dubbed) ? r.dubbed : null,
        episodesCount: Number.isFinite(r.episodes) ? r.episodes : null,
        matchType: "cover_image",
        matchScore: 1,
      };
      cacheSet(cacheKey, data, SHOW_IDENTITY_TTL);
      return data;
    }
  }

  // Fallback: fetch detail pages only for candidates that had no AniList CDN cover
  // (TMDB / MAL covers don't embed an ID we can read directly).
  const needsDetail = [...candidates.keys()].filter(
    (id) => extractAnilistIdFromCover(candidates.get(id)?.cover_image) === null
  );
  const details = await Promise.all(
    needsDetail.map(async (id) => ({ id, detail: await fetchAnimeDetail(id).catch(() => null) }))
  );

  for (const { id, detail } of details) {
    if (detail?.anilist_id && Number(detail.anilist_id) === Number(anilistId)) {
      const data = {
        animeId: id,
        title: detail.title?.english || detail.title?.romaji || candidates.get(id)?.title?.english || id,
        anilistId: Number(anilistId),
        malId: detail.mal_id || null,
        subbed: Number.isFinite(detail.subbed) ? detail.subbed : null,
        dubbed: Number.isFinite(detail.dubbed) ? detail.dubbed : null,
        episodesCount: Number.isFinite(detail.episodes) ? detail.episodes : null,
        matchType: "anilist",
        matchScore: 1,
      };
      cacheSet(cacheKey, data, SHOW_IDENTITY_TTL);
      return data;
    }
  }

  if (malId) {
    for (const { id, detail } of details) {
      const detailMal = detail?.mal_id;
      if (detailMal && Number(detailMal) === Number(malId)) {
        const data = {
          animeId: id,
          title: detail.title?.english || detail.title?.romaji || id,
          anilistId: Number(anilistId),
          malId: Number(detailMal),
          subbed: Number.isFinite(detail.subbed) ? detail.subbed : null,
          dubbed: Number.isFinite(detail.dubbed) ? detail.dubbed : null,
          episodesCount: Number.isFinite(detail.episodes) ? detail.episodes : null,
          matchType: "mal",
          matchScore: 0.9,
        };
        cacheSet(cacheKey, data, SHOW_IDENTITY_TTL);
        return data;
      }
    }
  }

  throw new Error(`No confirmed reanime match for AniList ${anilistId}`);
}
__name(resolveSeries, "resolveSeries");
async function fetchEpisodesList(animeId, limit = 2000) {
  const data = await reanimeFetch(`/api/v1/anime/${animeId}/episodes?${new URLSearchParams({ limit })}`).then(async (r) => {
    const _raw = await r.text();
    if (!r.ok) { const _e = new Error(`reanime episodes ${r.status}`); _e.rawBody = _raw; throw _e; }
    try { return JSON.parse(_raw); } catch (_pe) { _pe.rawBody = _raw; throw _pe; }
  });
  return Array.isArray(data?.data) ? data.data : [];
}
__name(fetchEpisodesList, "fetchEpisodesList");
async function fetchAnizip(anilistId) {
  return fetch(`${ANIZIP2}?anilist_id=${anilistId}`).then((r) => r.json()).catch(() => null);
}
__name(fetchAnizip, "fetchAnizip");
function mergeEpisode(anilistId, ep, meta, audio) {
  const number = ep.episode_number;
  return {
    id: `watch/reanime/${anilistId}/${audio}/reanime-${number}`,
    number,
    title: meta?.title?.en || meta?.title?.["x-jat"] || ep.title || `Episode ${number}`,
    titleJapanese: meta?.title?.ja || ep.title_japanese || null,
    titleRomanji: meta?.title?.["x-jat"] || ep.title_romanji || null,
    image: meta?.image || ep.thumbnail || null,
    airDate: meta?.airdate || ep.aired || null,
    duration: meta?.runtime ? meta.runtime * 60 : (ep.duration ? ep.duration * 60 : null),
    score: null,
    filler: ep.is_filler ?? meta?.filler ?? false,
    recap: ep.is_recap ?? false,
    description: meta?.overview || ep.description || null,
    audio
  };
}
__name(mergeEpisode, "mergeEpisode");
function json3(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
}
__name(json3, "json");
async function handleEpisodes3(anilistId, url) {
  const series = await resolveSeries(anilistId);
  const [reanimeEps, anizip] = await Promise.all([
    fetchEpisodesList(series.animeId),
    fetchAnizip(anilistId)
  ]);
  if (!reanimeEps.length) return json3({ error: `No reanime episodes found for AniList ID ${anilistId} (slug ${series.animeId})` }, 404);
  const episodes = reanimeEps.map((ep) => {
    const meta = anizip?.episodes?.[String(ep.episode_number)] ?? null;
    return mergeEpisode(anilistId, ep, meta, "sub");
  }).sort((a, b) => a.number - b.number);
  return json3({
    anime: series.title,
    anilistId: Number(anilistId),
    malId: series.malId,
    animeId: series.animeId,
    episodes,
    pagination: { currentPage: 1, lastPage: 1, hasNextPage: false }
  });
}
__name(handleEpisodes3, "handleEpisodes");
async function resolveStream3(anilistId, audio, ep, env) {
  const secret = env?.PROXY_SECRET || globalThis.process?.env?.PROXY_SECRET;
  return selectHls(anilistId, ep, audio, async (server, signal) => {
    let fallbackVariant, fallbackQuality;
    const check = createStreamCheck(stream => {
      const path = buildReanimeProxyUrl(stream.url, stream.key ?? stream.playlist_key, FLIX + "/", audio);
      return signProxyUrl(path, secret);
    }, request => proxyHandler.fetch(request, env), signal, (index, quality) => {
      fallbackVariant = index;
      fallbackQuality = quality;
    });
    const fetchImpl = (url, options = {}) => fetch(url, {
      ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(7000)])
    });
    const embed = await fetchImpl(server.dataLink, { headers: { ...H, Referer: BASE + "/" } });
    if (!embed.ok) throw Error("FlixCloud HTTP " + embed.status);
    const stream = await extractFlixcloud(await embed.text(), {
      fetchImpl, apiBase: FLIX, headers: H, referer: BASE + "/"
    });
    if (signal.aborted || !await check(stream)) throw Error("Playlist or segment unavailable");
    return { ...stream, fallbackVariant, fallbackQuality };
  }, url => catalogResponse(url, env));
}

function buildReanimeProxyUrl(streamUrl, key = null, ref = "https://flixcloud.cc/", prefAudio = null, fallbackVariant) {
  if (!streamUrl) return null;
  let p = `/proxy?url=${encodeURIComponent(streamUrl)}&ref=${encodeURIComponent(ref)}`;
  if (key) {
    p += `&key=${encodeURIComponent(key)}`;
  }
  if (Number.isInteger(fallbackVariant)) p += `&ree_variant=${fallbackVariant}`;
  if (prefAudio === "sub" || prefAudio === "dub") {
    p += `&pref_audio=${prefAudio}`;
  }
  return p;
}

async function handleWatch3(anilistId, audio, epNum, origin, env) {
  if (audio !== "sub" && audio !== "dub") return json3({ error: "audio must be sub or dub" }, 400);
  const ep = parseInt(epNum);
  if (isNaN(ep)) return json3({ error: `Invalid episode: ${epNum}` }, 400);
  let resolved;
  try {
    resolved = await resolveStream3(anilistId, audio, ep, env);
  } catch (e) {
    return json3({ error: e.message }, e.status ?? 500);
  }
  const { source, stream, server } = resolved;
  const series = cacheGet("np:match2:reanime:" + anilistId)?.data;
  const key = stream.key ?? stream.playlist_key ?? null;
  const proxied = buildReanimeProxyUrl(stream.url, key, FLIX + "/", audio, stream.fallbackVariant);
  const item = {
    server: server.serverName, audio, index: 0, url: stream.url, proxied_url: proxied,
    type: "hls", embed: server.dataLink, key, playlist_key: key,
    ...(stream.fallbackQuality ? { quality: stream.fallbackQuality } : {}),
    subtitles: stream.subtitles ?? [], thumbnails_vtt: stream.thumbnails_vtt ?? null,
    video_title: stream.video_title ?? null, intro: stream.intro_chapter ?? null,
    outro: stream.outro_chapter ?? null, headers: { Referer: FLIX + "/", "User-Agent": UA5 }
  };
  const metadata = { name: server.serverName, type: audio };
  return json3({
    source, anime: series?.title || "AniList-" + anilistId, slug: series?.animeId || String(anilistId),
    ep, audio, server: server.serverName, stream_url: stream.url, proxied_stream_url: proxied,
    streams: [item], subtitles: item.subtitles, thumbnails_vtt: item.thumbnails_vtt,
    video_title: item.video_title, intro: item.intro, outro: item.outro,
    intro_start: item.intro?.start ?? null, intro_end: item.intro?.end ?? null,
    outro_start: item.outro?.start ?? null, outro_end: item.outro?.end ?? null,
    embeds: [{ ...metadata, url: server.dataLink }],
    allServers: [{ ...metadata, embed: server.dataLink }], failedServers: []
  });
}
__name(handleWatch3, "handleWatch");
async function handleStream3(anilistId, audio, epNum, request = null, env = {}) {
  if (audio !== "sub" && audio !== "dub") return json3({ error: "audio must be sub or dub" }, 400);
  const ep = parseInt(epNum);
  if (isNaN(ep)) return json3({ error: `Invalid episode: ${epNum}` }, 400);
  let resolved;
  try {
    resolved = await resolveStream3(anilistId, audio, ep, env);
  } catch (e) {
    return json3({ error: e.message }, e.status ?? 500);
  }
  const topKey = resolved.stream?.key ?? resolved.stream?.playlist_key ?? null;
  const target = await signProxyUrl(buildReanimeProxyUrl(resolved.stream?.url, topKey, `${FLIX}/`, audio, resolved.stream.fallbackVariant),
    env?.PROXY_SECRET || globalThis.process?.env?.PROXY_SECRET);

  const reqUrl = request ? new URL(request.url) : null;
  if (reqUrl && reqUrl.searchParams.get("redirect") === "true") {
    return new Response(null, {
      status: 302,
      headers: {
        "Location": target,
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store"
      }
    });
  }

  // DIRECT STREAMING: Return 200 OK directly with rewritten M3U8 content!
  // Zero 302 redirect round-trip overhead!
  const reqHost = reqUrl ? reqUrl.host : `localhost:${process.env.PORT || 3020}`;
  const proto = reqUrl?.protocol || "http:";
  const proxyUrl = `${proto}//${reqHost}${target}`;

  const proxyRequest = new Request(proxyUrl, {
    method: "GET",
    headers: {
      "User-Agent": request?.headers?.get("User-Agent") || UA5,
      Accept: "*/*",
      Referer: request?.headers?.get("Referer") || `${proto}//${reqHost}/`,
      Origin: request?.headers?.get("Origin") || `${proto}//${reqHost}`,
    },
  });

  const proxyResponse = await proxyHandler.fetch(proxyRequest, env);
  if (proxyResponse.ok) {
    const contentType = proxyResponse.headers.get("content-type") || "";
    if (contentType.includes("mpegurl") || contentType.includes("application/x-mpegURL") || target.includes(".m3u8")) {
      const text = await proxyResponse.text();
      if (!text.trimStart().startsWith("#EXTM3U")) return json3({ error: "Invalid HLS playlist" }, 502);
      if (text.includes("#EXT-X-MEDIA:TYPE=AUDIO")) {
        const isDub = audio === "dub";
        const lines = text.split(/\r?\n/);
        const rewritten = lines.map(line => {
          if (!line.startsWith("#EXT-X-MEDIA:TYPE=AUDIO")) return line;
          const isEng = /LANGUAGE="?eng?"?/i.test(line) || /NAME="?[^"]*english/i.test(line);
          const isJpn = /LANGUAGE="?(ja|jpn)"?/i.test(line) || /NAME="?[^"]*(native|japanese)/i.test(line);
          if (isDub) {
            if (isEng) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=YES").replace(/AUTOSELECT=(NO|YES)/i, "AUTOSELECT=YES");
            else if (isJpn) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=NO");
          } else {
            if (isJpn) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=YES").replace(/AUTOSELECT=(NO|YES)/i, "AUTOSELECT=YES");
            else if (isEng) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=NO");
          }
          return line;
        }).join("\n");
        const outHeaders = new Headers(proxyResponse.headers);
        outHeaders.set("Access-Control-Allow-Origin", "*");
        outHeaders.set("Cache-Control", "no-store");
        outHeaders.delete("content-length");
        return new Response(rewritten, {
          status: proxyResponse.status,
          headers: outHeaders
        });
      }
      const headers = new Headers(proxyResponse.headers);
      headers.set("Cache-Control", "no-store");
      headers.delete("content-length");
      return new Response(text, { headers });
    }
  }
  return proxyResponse;
}
__name(handleStream3, "handleStream");
var reanime_default = {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,OPTIONS", "Access-Control-Allow-Headers": "*" } });
    }
    try {
      let m;
      if (path === "/healthz") return json3({ status: "ok", provider: "reanime" });
      m = path.match(/^\/episodes\/(\d+)$/);
      if (m) return await handleEpisodes3(m[1], url);
      m = path.match(/^\/watch\/(\d+)\/(sub|dub)\/(\d+)$/);
      if (m) return await handleWatch3(m[1], m[2], m[3], url.origin, env);
      m = path.match(/^\/stream\/(\d+)\/(sub|dub)\/(\d+)$/);
      if (m) return await handleStream3(m[1], m[2], m[3], request, env);
      return json3({ error: "Not found", routes: ["GET /episodes/:anilistId", "GET /watch/:anilistId/sub|dub/:ep", "GET /stream/:anilistId/sub|dub/:ep"] }, 404);
    } catch (err) {
      return json3({ error: err.message, "Raw-ERROR": err.rawBody ?? null, ...err.debug ? { debug: err.debug } : {}, stack: err.stack }, 500);
    }
  }
};
async function getEpisodes3(anilistId, ctx = {}) {
  const series = await resolveSeries(anilistId, ctx);
  const anizip = ctx.anizip !== void 0 ? ctx.anizip : await fetchAnizip(anilistId);
  const reanimeEps = await fetchEpisodesList(series.animeId);
  if (!reanimeEps.length) throw new Error(`No reanime episodes found for AniList ${anilistId} (slug ${series.animeId})`);

  const hasSub = series.subbed == null || series.subbed > 0;
  const dubCount = series.dubbed ?? 0;
  const sub = [], dub = [];
  for (const ep of reanimeEps) {
    const meta = anizip?.episodes?.[String(ep.episode_number)] ?? null;
    if (hasSub) sub.push(mergeEpisode(anilistId, ep, meta, "sub"));
    if (dubCount > 0 && ep.episode_number <= dubCount) dub.push(mergeEpisode(anilistId, ep, meta, "dub"));
  }
  sub.sort((a, b) => a.number - b.number);
  dub.sort((a, b) => a.number - b.number);
  return {
    meta: { title: series.title, malId: series.malId, animeId: series.animeId },
    episodes: { sub, dub }
  };
}
__name(getEpisodes3, "getEpisodes");
export default reanime_default;
export { getEpisodes3 as getEpisodes };
