const __name = (fn, _) => fn;
import { getMedia } from '../core/anilist.js';
import { extractFlixcloud } from "../extractors/index.js";
import { buildTitleSearchQueries, buildTitles } from '../core/new-provider-utils.js';
import { get as cacheGet, set as cacheSet, isFresh as cacheIsFresh, SHOW_IDENTITY_TTL } from '../core/smartcache.js';
import proxyHandler from '../proxy/_worker.js';

var BASE = "https://reanime.bz";
var REANIME_DOMAINS = ["https://reanime.bz", "https://reanime.cz"];
var FLIX = "https://flixcloud.cc";
var ANIDREAM_BASE = "https://anidream.to";
var ANIDREAM_FLIX_FN = "5ebed94ee2be52c6280fe2b832298a7f8a78c1dc67d7f28b42231743b2ebde1a";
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

function buildAniDreamPayload(anilistId, episode, dub = false, server = 2) {
  return {
    t: {
      t: 10,
      i: 0,
      p: {
        k: ["data"],
        v: [
          {
            t: 10,
            i: 1,
            p: {
              k: ["anilistId", "episode", "dub", "server"],
              v: [
                { t: 0, s: Number(anilistId) },
                { t: 0, s: Number(episode) },
                { t: 2, s: dub ? 2 : 3 },
                { t: 0, s: Number(server) }
              ]
            },
            o: 0
          }
        ]
      },
      o: 0
    },
    f: 127,
    m: []
  };
}

function unpackSeroval(node) {
  if (!node || typeof node !== "object") return node;
  if (node.t === 0) return node.s;
  if (node.t === 1) return node.s;
  if (node.t === 2) return node.s === 2;
  if (node.t === 9 && Array.isArray(node.a)) return node.a.map(unpackSeroval);
  if (node.t === 10 && node.p?.k && node.p?.v) {
    const obj = {};
    node.p.k.forEach((key, idx) => {
      obj[key] = unpackSeroval(node.p.v[idx]);
    });
    return obj;
  }
  if (node.t === 11) return {};
  return node;
}

async function fetchAniDreamStream(anilistId, ep, dub = false, server = 2) {
  const payload = buildAniDreamPayload(anilistId, ep, dub, server);
  const url = `${ANIDREAM_BASE}/_serverFn/${ANIDREAM_FLIX_FN}?payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA5,
      "x-tsr-serverFn": "true",
      "Accept": "application/json, text/plain, */*",
      "Referer": `${ANIDREAM_BASE}/watch?id=${anilistId}&n=${ep}`
    },
    signal: AbortSignal.timeout(4000)
  });
  if (!res.ok) throw new Error(`AniDream RPC status ${res.status}`);
  const json = await res.json();
  const unpacked = unpackSeroval(json);
  if (unpacked?.result?.ok && unpacked?.result?.data?.streamUrl) {
    return unpacked.result.data;
  }
  throw new Error(unpacked?.result?.message || "No streamUrl from AniDream RPC");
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
async function validateAniDreamManifest(masterUrl) {
  if (!masterUrl || typeof masterUrl !== "string") return false;
  try {
    const mHeaders = { "User-Agent": UA5, Referer: `${FLIX}/`, Origin: FLIX, Accept: "*/*" };
    const mRes = await fetch(masterUrl, { headers: mHeaders, signal: AbortSignal.timeout(3000) });
    if (!mRes.ok) return false;
    const mText = (await mRes.text()).trim();
    if (!mText.startsWith("#EXTM3U")) return false;
    const childRel = mText.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    if (!childRel) return true;
    const childUrl = new URL(childRel, mRes.url || masterUrl).href;
    const cRes = await fetch(childUrl, { headers: mHeaders, signal: AbortSignal.timeout(3000) });
    if (!cRes.ok) return false;
    const cText = (await cRes.text()).trim();
    return cText.startsWith("#EXTM3U");
  } catch {
    return false;
  }
}

async function decryptFlixServers(servers, audio) {
  const seenServers = new Set();
  const uniqueServers = servers.filter((s) => {
    const key = `${s.serverName}:${s.dataType}:${s.dataLink}`;
    if (seenServers.has(key)) return false;
    seenServers.add(key);
    return true;
  });

  const isDub = audio === "dub";
  const decrypted = await Promise.all(uniqueServers.map(async (server, index) => {
    try {
      let targetEmbed = server.dataLink;
      if (targetEmbed && targetEmbed.includes("flixcloud")) {
        try {
          const u = new URL(targetEmbed);
          if (isDub) u.searchParams.set("a", "1");
          else u.searchParams.delete("a");
          targetEmbed = u.toString();
        } catch {}
      }
      const embedRes = await fetchWithRelayFallback(targetEmbed, { headers: { ...H, Referer: `${BASE}/` } });
      if (!embedRes.ok) throw new Error(`Embed fetch failed: ${embedRes.status}`);
      const stream = await extractFlixcloud(await embedRes.text(), {
        fetchImpl: fetchWithRelayFallback,
        apiBase: FLIX,
        headers: H,
        referer: `${BASE}/`,
      });
      return { server, stream, index };
    } catch (error) {
      return { server, error: error.message, index };
    }
  }));

  return {
    uniqueServers,
    decrypted,
    streams: decrypted.filter((item) => item.stream?.url),
    failedServers: decrypted.filter((item) => item.error),
  };
}

async function resolveStream3(anilistId, audio, ep) {
  const order = { "HD-2": 0, "HD-1": 1, "H-SUB": 2 };
  const byPrio = (arr) => arr.slice().sort((a, b) => (order[a.serverName] ?? 9) - (order[b.serverName] ?? 9));
  const audioTypes = audio === "sub" ? ["sub", "s-sub"] : ["dub", "s-dub"];

  // 0. ULTRA-FAST-PATH: AniDream direct pre-decrypted RPC stream (HD-2 primary, HD-1 fallback)
  try {
    const isDub = audio === "dub";
    let adData = null;
    let adServerName = "HD-2";
    let adVer = 2;

    for (const [srvNum, srvName] of [[2, "HD-2"], [1, "HD-1"]]) {
      let candidate = null;
      let unreachable = false;
      try {
        candidate = await fetchAniDreamStream(anilistId, ep, isDub, srvNum);
      } catch (err) {
        const msg = String(err?.message || "");
        if (/timeout|aborted|fetch failed|status 5\d\d/i.test(msg) || err?.name === "TimeoutError" || err?.name === "AbortError") {
          unreachable = true;
        }
      }
      if (candidate?.streamUrl && await validateAniDreamManifest(candidate.streamUrl)) {
        adData = candidate;
        adServerName = srvName;
        adVer = srvNum;
        break;
      }
      if (unreachable) break;
    }

    if (adData?.streamUrl) {
      const topStream = {
        url: adData.streamUrl,
        key: null,
        playlist_key: null,
        subtitles: Array.isArray(adData.subtitles) ? adData.subtitles : [],
        thumbnails_vtt: adData.thumbnailsVtt || null,
        video_title: null,
        intro_chapter: adData.chapters?.find(c => c.type === "intro" || c.title?.toLowerCase().includes("intro")) || null,
        outro_chapter: adData.chapters?.find(c => c.type === "outro" || c.title?.toLowerCase().includes("credit") || c.title?.toLowerCase().includes("outro")) || null,
      };

      const serverItem = {
        serverName: adServerName,
        dataType: audio,
        dataLink: `https://flixcloud.cc/e/${adData.fileCode || ""}?v=${adVer}${isDub ? "&a=1" : ""}`
      };

      // Non-blocking series lookup for title/slug
      let series = null;
      try {
        series = await Promise.race([
          resolveSeries(anilistId),
          new Promise((r) => setTimeout(() => r(null), 120))
        ]);
      } catch {}

      const title2 = series?.title || `AniList-${anilistId}`;
      const slug = series?.animeId || String(anilistId);

      return {
        title: title2,
        slug,
        watchData: null,
        stream: topStream,
        server: adServerName,
        servers: [serverItem],
        streams: [{ server: serverItem, stream: topStream, index: 0 }],
        failedServers: []
      };
    }
  } catch (adErr) {
    // Graceful fallback to existing Flixcloud / Reanime pipeline
  }

  // 1. FLIXCLOUD API FALLBACK: Direct /api/flix/${anilistId}/${ep} + WASM/AES decryption
  let flixData = null;
  try {
    const flixRes = await reanimeFetch(`/api/flix/${anilistId}/${ep}`);
    if (flixRes.ok) {
      flixData = await flixRes.json().catch(() => null);
    }
  } catch {}

  const flixServers = flixData?.success && Array.isArray(flixData?.servers)
    ? byPrio(flixData.servers.filter((s) => audioTypes.includes(s.dataType)))
    : [];

  if (flixServers.length > 0) {
    const { uniqueServers, streams, failedServers } = await decryptFlixServers(flixServers, audio);
    if (streams.length > 0) {
      // Background non-blocking series lookup to get title/slug if available
      let series = null;
      try {
        series = await Promise.race([
          resolveSeries(anilistId),
          new Promise((r) => setTimeout(() => r(null), 120))
        ]);
      } catch {}

      const title2 = series?.title || `AniList-${anilistId}`;
      const slug = series?.animeId || String(anilistId);

      return {
        title: title2,
        slug,
        watchData: null,
        stream: streams[0].stream,
        server: streams[0].server.serverName,
        servers: uniqueServers,
        streams,
        failedServers,
      };
    }
  }

  // 2. SLOW-PATH FALLBACK: Full resolveSeries search + /api/watch/${slug}/${ep}
  const series = await resolveSeries(anilistId);
  const title2 = series.title;
  const slug = series.animeId;
  const [watchRes, fallbackFlixRes] = await Promise.allSettled([
    reanimeFetch(`/api/watch/${slug}/${ep}`).then(async (r) => {
      const _raw = await r.text();
      if (!r.ok) { const _e = new Error(`watch ${r.status}`); _e.rawBody = _raw; throw _e; }
      try { return JSON.parse(_raw); } catch (_pe) { _pe.rawBody = _raw; throw _pe; }
    }),
    reanimeFetch(`/api/flix/${anilistId}/${ep}`).then(async (r) => {
      const _raw = await r.text();
      if (!r.ok) { const _e = new Error(`flix ${r.status}`); _e.rawBody = _raw; throw _e; }
      try { return JSON.parse(_raw); } catch (_pe) { _pe.rawBody = _raw; throw _pe; }
    })
  ]);
  const watchData = watchRes.status === "fulfilled" ? watchRes.value : null;
  const flixFallback = fallbackFlixRes.status === "fulfilled" ? fallbackFlixRes.value : null;
  const links = [...watchData?.episode_links ?? []];
  if (flixFallback?.success && flixFallback?.servers) {
    const seen = new Set(links.map((s) => s["$id"]));
    for (const s of flixFallback.servers) {
      if (!seen.has(s["$id"])) links.push(s);
    }
  }
  const servers = byPrio(links.filter((s) => audioTypes.includes(s.dataType)));
  if (!servers.length) throw Object.assign(new Error(`No ${audio} servers for "${title2}" ep ${ep}`), { status: 404 });
  const { uniqueServers, decrypted, streams, failedServers } = await decryptFlixServers(servers, audio);
  if (!streams.length) {
    const error = decrypted.find((item) => item.error)?.error || "No decrypted streams";
    throw Object.assign(new Error(error), { status: 502 });
  }
  return { title: title2, slug, watchData, stream: streams[0].stream, server: streams[0].server.serverName, servers: uniqueServers, streams, failedServers };
}
__name(resolveStream3, "resolveStream");
function buildReanimeProxyUrl(streamUrl, key = null, ref = "https://flixcloud.cc/", prefAudio = null) {
  if (!streamUrl) return null;
  let p = `/proxy?url=${encodeURIComponent(streamUrl)}&ref=${encodeURIComponent(ref)}`;
  if (key) {
    p += `&key=${encodeURIComponent(key)}`;
  }
  if (prefAudio === "sub" || prefAudio === "dub") {
    p += `&pref_audio=${prefAudio}`;
  }
  return p;
}

async function handleWatch3(anilistId, audio, epNum, origin) {
  if (audio !== "sub" && audio !== "dub") return json3({ error: "audio must be sub or dub" }, 400);
  const ep = parseInt(epNum);
  if (isNaN(ep)) return json3({ error: `Invalid episode: ${epNum}` }, 400);
  let resolved;
  try {
    resolved = await resolveStream3(anilistId, audio, ep);
  } catch (e) {
    return json3({ error: e.message, "Raw-ERROR": e.rawBody ?? null, stack: e.stack }, e.status ?? 500);
  }
  const { title: title2, slug, watchData, stream, server, servers, streams, failedServers } = resolved;
  const seenStreamUrls = new Set();
  const cleanStreams = streams.map(({ server: source, stream: item, index }) => {
    const key = item.key ?? item.playlist_key ?? null;
    const proxied_url = buildReanimeProxyUrl(item.url, key, `${FLIX}/`, audio);
    return {
      server: source.serverName,
      audio: source.dataType,
      index,
      url: item.url,
      proxied_url,
      type: "hls",
      embed: source.dataLink,
      key,
      playlist_key: key,
      subtitles: item.subtitles ?? [],
      thumbnails_vtt: item.thumbnails_vtt ?? null,
      video_title: item.video_title ?? null,
      intro: item.intro_chapter ?? null,
      outro: item.outro_chapter ?? null,
      headers: {
        Referer: `${FLIX}/`,
        "User-Agent": UA5
      }
    };
  }).filter((item) => {
    if (seenStreamUrls.has(item.url)) return false;
    seenStreamUrls.add(item.url);
    return true;
  });
  const isDub = audio === "dub";
  const formatEmbed = (link) => {
    if (!link || typeof link !== "string") return link;
    try {
      const u = new URL(link);
      if (u.hostname.includes("flixcloud")) {
        if (!u.searchParams.has("v")) u.searchParams.set("v", "2");
        if (isDub) u.searchParams.set("a", "1");
        else u.searchParams.delete("a");
        return u.toString();
      }
    } catch {}
    return link;
  };
  const embeds = servers.map((s) => ({ name: s.serverName, type: s.dataType, url: formatEmbed(s.dataLink) }));
  const topKey = stream?.key ?? stream?.playlist_key ?? null;
  const proxiedStreamUrl = cleanStreams[0]?.proxied_url || buildReanimeProxyUrl(stream?.url, topKey, `${FLIX}/`, audio);

  return json3({
    anime: title2,
    slug,
    ep,
    audio,
    server,
    stream_url: stream.url,
    proxied_stream_url: proxiedStreamUrl,
    streams: cleanStreams,
    subtitles: stream.subtitles,
    thumbnails_vtt: stream.thumbnails_vtt,
    video_title: stream.video_title,
    intro: stream.intro_chapter,
    outro: stream.outro_chapter,
    intro_start: watchData?.intro_start ?? null,
    intro_end: watchData?.intro_end ?? null,
    outro_start: watchData?.outro_start ?? null,
    outro_end: watchData?.outro_end ?? null,
    embeds,
    allServers: servers.map((s) => ({ name: s.serverName, type: s.dataType, embed: formatEmbed(s.dataLink) })),
    failedServers: failedServers.map((s) => ({ name: s.server.serverName, type: s.server.dataType, error: s.error }))
  });
}
__name(handleWatch3, "handleWatch");
async function handleStream3(anilistId, audio, epNum, request = null, env = {}) {
  if (audio !== "sub" && audio !== "dub") return json3({ error: "audio must be sub or dub" }, 400);
  const ep = parseInt(epNum);
  if (isNaN(ep)) return json3({ error: `Invalid episode: ${epNum}` }, 400);
  let resolved;
  try {
    resolved = await resolveStream3(anilistId, audio, ep);
  } catch (e) {
    return json3({ error: e.message, "Raw-ERROR": e.rawBody ?? null, stack: e.stack }, e.status ?? 500);
  }
  const topKey = resolved.stream?.key ?? resolved.stream?.playlist_key ?? null;
  const target = buildReanimeProxyUrl(resolved.stream?.url, topKey, `${FLIX}/`) || resolved.stream?.url;

  const reqUrl = request ? new URL(request.url) : null;
  if (reqUrl && reqUrl.searchParams.get("redirect") === "true") {
    return new Response(null, {
      status: 302,
      headers: {
        "Location": target,
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=1800"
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
        outHeaders.set("Cache-Control", "public, max-age=1800");
        outHeaders.delete("content-length");
        return new Response(rewritten, {
          status: proxyResponse.status,
          headers: outHeaders
        });
      }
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
      if (m) return await handleWatch3(m[1], m[2], m[3], url.origin);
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
