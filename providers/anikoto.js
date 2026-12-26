import { partnerMedia } from "../core/episode-sync.js";
import { providerGet } from "../core/provider-request.js";
import { cachedHls, embedId, resolveHls, validatePlaylist } from "./anikoto-hls.js";
import { signProxyUrl, getWreqFetch, fetchViaWarp, fetchViaCfRelay } from "../proxy/_worker.js";
import { readCatalog, updateCatalog } from "../core/anikoto-store.js";
import { getMedia } from '../core/anilist.js';
import { extractMegaPlayDetails } from "../extractors/megaplay.js";
import { buildTitleSearchQueries, buildTitles, decodeEntities, titleIdentityScore } from "../core/new-provider-utils.js";
import { get, set, isFresh, SHOW_IDENTITY_TTL } from "../core/smartcache.js";
import { getDownloadsFromDb, saveDownloadsToDb } from "../core/anikoto-downloads-db.js";

const BASE = "https://anikototv.bz";
const ANIKOTO = "https://anikototv.bz";
const MAPPER = "https://mapper.nekostream.site/api/mal";
const ANIZIP = "https://api.ani.zip/mappings";
const SPOOF_REF = "https://hianimes.re/";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

let ANIKOTO_DB;
function loadAnikotoDb() { ANIKOTO_DB = readCatalog(); }

const LANG_MAP = {
  en: "en", english: "en", ja: "ja", japanese: "ja",
  fr: "fr", french: "fr", de: "de", german: "de",
  es: "es", spanish: "es", pt: "pt", portuguese: "pt"
};

function normalize(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function httpGet(url, headers = {}) {
  const reqHeaders = { "User-Agent": UA, Accept: "text/html,*/*", ...headers };
  const signal = AbortSignal.timeout(12000);
  let res = await providerGet(url, { signal, headers: reqHeaders });
  if (res.status === 403 || res.status >= 500) {
    const wreq = await getWreqFetch().catch(() => null);
    if (wreq) {
      try {
        const wRes = await wreq(url, { method: "GET", headers: reqHeaders, redirect: "follow", signal });
        if (wRes.ok) res = wRes;
      } catch {}
    }
    if (!res.ok) {
      try {
        const warpRes = await fetchViaWarp(url, { method: "GET", headers: reqHeaders, signal });
        if (warpRes && warpRes.ok) res = warpRes;
      } catch {}
    }
    if (!res.ok) {
      try {
        const rRes = await fetchViaCfRelay(url, "GET", reqHeaders.Referer || `${ANIKOTO}/`, UA, undefined, undefined, signal);
        if (rRes && rRes.ok) res = rRes;
      } catch {}
    }
  }
  if (!res.ok) {
    const _raw = await res.text().catch(() => null);
    const _e = new Error(`HTTP ${res.status} fetching ${url}`);
    _e.rawBody = _raw;
    throw _e;
  }
  return res.text();
}

async function getJSON(url, headers = {}) {
  const res = await providerGet(url, { signal: AbortSignal.timeout(12000), headers: { "User-Agent": UA, Accept: "application/json,*/*", ...headers } });
  if (!res.ok) {
    const _raw = await res.text().catch(() => null);
    const _e = new Error(`HTTP ${res.status} fetching ${url}`);
    _e.rawBody = _raw;
    throw _e;
  }
  return res.json();
}

const MODIFIERS = [
  "ova", "movie", "special", "specials", "tales", "journal", "part", "season", "kanwa", "spin-off", "theatre"
];

function scoreCandidate(cand, primaryEn, primaryRom, synonyms) {
  let score = 0;
  const candNameNorm = normalize(cand.name);
  const candJpNorm   = normalize(cand.jp);
  const candSlugNorm = normalize(cand.slug);

  const normEn  = normalize(primaryEn);
  const normRom = normalize(primaryRom);

  if (normEn && candNameNorm === normEn) score += 1000;
  if (normRom && candNameNorm === normRom) score += 900;
  if (normRom && candJpNorm === normRom) score += 800;

  const targetText = `${primaryEn || ""} ${primaryRom || ""} ${(synonyms || []).join(" ")}`.toLowerCase();
  
  for (const mod of MODIFIERS) {
    const candHasMod = candNameNorm.includes(mod) || candSlugNorm.includes(mod);
    const targetHasMod = targetText.includes(mod);
    if (candHasMod && !targetHasMod) {
      score -= 300;
    }
  }

  for (const t of [primaryEn, primaryRom, ...(synonyms || [])]) {
    const normT = normalize(t);
    if (!normT || normT.length < 3) continue;

    if (candNameNorm === normT) score += 200;
    else if (candNameNorm.startsWith(normT) || normT.startsWith(candNameNorm)) score += 80;
    else if (candNameNorm.includes(normT) || normT.includes(candNameNorm)) score += 40;

    if (candJpNorm && candJpNorm === normT) score += 100;
  }

  const lengthDiff = Math.abs(candNameNorm.length - (normEn || normRom || "").length);
  score -= lengthDiff * 2;

  return score;
}

async function searchAnikoto(query) {
  const searchHtml = await httpGet(`${ANIKOTO}/filter?keyword=${encodeURIComponent(query)}`, { Referer: `${ANIKOTO}/` });
  const candidates = [];
  
  const re = /<a\s+class="name d-title"\s+href="(?:https?:\/\/anikototv\.(?:to|bz))?\/watch\/([^"/]+)(?:\/ep-\d+)?"[^>]*data-jp="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(searchHtml)) !== null) {
    const slug = m[1];
    const jp = decodeEntities(m[2].trim());
    const name = decodeEntities(m[3].replace(/<[^>]*>/g, "").trim());
    candidates.push({ slug, name, jp });
  }

  if (!candidates.length) {
    const reFallback = /<a\s+href="(?:https?:\/\/anikototv\.(?:to|bz))?\/watch\/([^"/]+)(?:\/ep-\d+)?"[^>]*>([\s\S]*?)<\/a>/g;
    while ((m = reFallback.exec(searchHtml)) !== null) {
      candidates.push({ slug: m[1], name: m[1], jp: "" });
    }
  }

  const seen = new Set();
  return candidates.filter(c => {
    if (seen.has(c.slug)) return false;
    seen.add(c.slug);
    return true;
  });
}

function parseEpisodeRows(html) {
  const rows = [];
  const re = /<a\s+[^>]*data-id="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const match of html.matchAll(re)) {
    const tag = match[0];
    const getAttr = (name) => tag.match(new RegExp(`data-${name}="([^"]*)"`))?.[1] ?? "";
    const number = Number.parseInt(getAttr("num"), 10);
    if (!Number.isInteger(number)) continue;
    const title = decodeEntities(match[2].match(/<span\s+class="d-title"[^>]*>([\s\S]*?)<\/span>/i)?.[1]?.replace(/<[^>]*>/g, "").trim() ?? "");
    rows.push({
      number,
      ids: getAttr("ids"),
      hasSub: getAttr("sub") === "1",
      hasDub: getAttr("dub") === "1",
      malId: Number.parseInt(getAttr("mal"), 10) || null,
      slug: getAttr("slug"),
      timestamp: getAttr("timestamp"),
      title: title || `Episode ${number}`,
    });
  }
  return rows;
}

async function inspectAnikotoCandidate(candidate) {
  let showId = candidate.showId;
  if (!showId) {
    const watchHtml = await httpGet(`${ANIKOTO}/watch/${candidate.slug}`, { Referer: `${ANIKOTO}/` });
    showId = watchHtml.match(/data-id="(\d+)"/)?.[1];
  }
  if (!showId) return null;
  const listJson = await getJSON(`${ANIKOTO}/ajax/episode/list/${showId}`, {
    "X-Requested-With": "XMLHttpRequest",
    Referer: `${ANIKOTO}/watch/${candidate.slug}`,
  });
  const episodes = parseEpisodeRows(listJson.result || "");
  return episodes.length ? { ...candidate, showId, episodes } : null;
}

export function compatibleShow(row, media, verified) {
  if (!row) return false;
  const format = String(media?.format || verified?.format || "").toUpperCase();
  const type = String(row.type || "").toUpperCase();
  if (type === "MOVIE" && !format && verified?.episodes?.[2] && verified.slug !== row.slug) return false;
  if (row.anilist_id && media?.id && Number(row.anilist_id) !== Number(media.id)) return false;
  const mal = media?.idMal || verified?.mal_id;
  if (mal && row.mal_id && Number(mal) !== Number(row.mal_id)) return false;
  if (format.startsWith("TV") && type === "MOVIE" || format === "MOVIE" && type.startsWith("TV")) return false;
  return true;
}

async function findAnikotoShow(media, anizip) {
  const cacheKey = `anikoto:show:v3:${media.id}`;
  const cached = get(cacheKey);
  if (isFresh(cached)) {
    return cached.data;
  }

  loadAnikotoDb();

  // Instant DB lookup by AniList ID or MAL ID
  const dbMatch = ANIKOTO_DB.by_anilist?.[String(media.id)] ||
                  (media.idMal ? ANIKOTO_DB.by_mal?.[String(media.idMal)] : null);

  if (dbMatch?.slug && compatibleShow(dbMatch, media, ANIKOTO_DB.aniyan?.[media.id])) {
    const directCandidate = {
      slug: dbMatch.slug,
      name: dbMatch.title,
      jp: dbMatch.jp_title || "",
      showId: dbMatch.show_id,
    };
    const inspected = await inspectAnikotoCandidate(directCandidate).catch(() => null);
    if (inspected?.episodes?.length && (!media.idMal || inspected.episodes.some(ep => ep.malId === Number(media.idMal)) || !inspected.episodes.some(ep => ep.malId))) {
      const showData = {
        ...inspected,
        title: media.title?.english || media.title?.romaji || inspected.name,
      };
      set(cacheKey, showData, SHOW_IDENTITY_TTL);
      return showData;
    }
  }

  const mappings = anizip ?? await getJSON(`${ANIZIP}?anilist_id=${media.id}`).catch(() => null);
  const titles = [...new Set(buildTitles(media, mappings).filter(Boolean))];
  const primaryTitles = [media.title?.english, media.title?.romaji].filter(Boolean);

  // Fast search: search primary titles first (1 fast round)
  const primaryKeywords = buildTitleSearchQueries(primaryTitles.length ? primaryTitles : titles, 4);
  const allCandidatesMap = new Map();

  const primaryResults = await Promise.all(
    primaryKeywords.map((keyword) => searchAnikoto(keyword).catch(() => []))
  );
  for (const list of primaryResults) {
    for (const candidate of list) allCandidatesMap.set(candidate.slug, candidate);
  }

  // If no candidates found, fallback to broader query list
  if (allCandidatesMap.size === 0) {
    const fallbackKeywords = buildTitleSearchQueries(titles, 12).filter((k) => !primaryKeywords.includes(k));
    const fallbackResults = await Promise.all(
      fallbackKeywords.map((keyword) => searchAnikoto(keyword).catch(() => []))
    );
    for (const list of fallbackResults) {
      for (const candidate of list) allCandidatesMap.set(candidate.slug, candidate);
    }
  }

  const candidates = [...allCandidatesMap.values()].filter(candidate => !dbMatch || candidate.slug !== dbMatch.slug || compatibleShow(dbMatch, media, ANIKOTO_DB.aniyan?.[media.id])).map((candidate) => {
    const titleScore = titleIdentityScore(titles, [candidate.name, candidate.jp, candidate.slug.replace(/-/g, " ")]);
    return { ...candidate, titleScore, legacyScore: scoreCandidate(candidate, media.title?.english, media.title?.romaji, media.synonyms || []) };
  }).filter((candidate) => candidate.titleScore >= 0.28)
    .sort((left, right) => right.titleScore - left.titleScore || right.legacyScore - left.legacyScore)
    .slice(0, 8);

  if (!candidates.length) throw new Error(`No confident Anikoto title candidates for AniList ${media.id}`);

  // Fast path: inspect the top 4 candidates first
  const topCandidates = candidates.slice(0, 4);
  const inspected = [];
  const topBatch = await Promise.allSettled(topCandidates.map(inspectAnikotoCandidate));
  for (const result of topBatch) {
    if (result.status === "fulfilled" && result.value) inspected.push(result.value);
  }

  const expectedMal = Number(media.idMal) || null;
  // If no exact MAL match found in top 4 and more candidates exist, inspect remaining candidates
  if (expectedMal && !inspected.some((c) => c.episodes.some((e) => e.malId === expectedMal)) && candidates.length > 4) {
    const remaining = candidates.slice(4);
    const remBatch = await Promise.allSettled(remaining.map(inspectAnikotoCandidate));
    for (const result of remBatch) {
      if (result.status === "fulfilled" && result.value) inspected.push(result.value);
    }
  }

  if (expectedMal) {
    const exact = inspected.filter((candidate) => candidate.episodes.some((episode) => episode.malId === expectedMal));
    if (exact.length) {
      const expectedEpisodes = Number(media.episodes) > 0 ? Number(media.episodes) : null;
      const getMatchMetrics = (candidate) => {
        const rows = candidate.episodes.filter((episode) => episode.malId === expectedMal);
        const numbers = new Set(rows.map((episode) => episode.number));
        const expectedRange = expectedEpisodes
          ? new Set(rows.map((episode) => episode.number).filter((number) => number >= 1 && number <= expectedEpisodes)).size
          : 0;
        return {
          completeRange: expectedEpisodes !== null && expectedRange === expectedEpisodes,
          exactCount: expectedEpisodes !== null && numbers.size === expectedEpisodes,
          expectedRange,
          excess: expectedEpisodes === null ? 0 : Math.max(0, numbers.size - expectedEpisodes),
        };
      };
      exact.sort((left, right) => {
        const leftMetrics = getMatchMetrics(left);
        const rightMetrics = getMatchMetrics(right);
        return Number(rightMetrics.completeRange) - Number(leftMetrics.completeRange)
          || Number(rightMetrics.exactCount) - Number(leftMetrics.exactCount)
          || rightMetrics.expectedRange - leftMetrics.expectedRange
          || leftMetrics.excess - rightMetrics.excess
          || right.titleScore - left.titleScore;
      });
      const chosen = exact[0];
      const episodes = chosen.episodes.filter((episode) => episode.malId === expectedMal);
      const numbers = new Set(episodes.map((episode) => episode.number));
      for (const candidate of exact.slice(1)) {
        const rows = candidate.episodes.filter((episode) => episode.malId === expectedMal);
        if (!rows.length || rows.some((episode) => numbers.has(episode.number))) continue;
        for (const episode of rows) {
          numbers.add(episode.number);
          episodes.push(episode);
        }
      }
      episodes.sort((left, right) => left.number - right.number);
      if (expectedEpisodes && episodes.length > expectedEpisodes) {
        const expectedRange = new Map();
        for (const episode of episodes) {
          if (episode.number >= 1 && episode.number <= expectedEpisodes && !expectedRange.has(episode.number)) {
            expectedRange.set(episode.number, episode);
          }
        }
        if (expectedRange.size === expectedEpisodes) {
          episodes.splice(0, episodes.length, ...[...expectedRange.values()].sort((left, right) => left.number - right.number));
        }
      }
      const showData = { ...chosen, title: chosen.name, episodes, malId: expectedMal };
      set(cacheKey, showData, SHOW_IDENTITY_TTL);
      return showData;
    }
  }

  const viable = inspected.filter((candidate) => {
    const hasProviderMal = candidate.episodes.some((episode) => episode.malId);
    return candidate.titleScore >= 0.72 && (!expectedMal || !hasProviderMal);
  }).sort((left, right) => right.titleScore - left.titleScore || right.legacyScore - left.legacyScore);
  const chosen = viable[0];
  const runnerUp = viable[1];
  if (!chosen || (runnerUp && chosen.titleScore - runnerUp.titleScore < 0.08)) {
    throw new Error(`No confident Anikoto identity match for AniList ${media.id}`);
  }
  const showData = { ...chosen, title: chosen.name, malId: expectedMal };
  set(cacheKey, showData, SHOW_IDENTITY_TTL);
  return showData;
}

function mapTrack(t, source) {
  const label = t.label ?? "";
  const langKey = label.toLowerCase().split(" ")[0];
  return {
    url: t.file,
    label: label || "English",
    srclang: LANG_MAP[langKey] ?? "en",
    default: t.default ?? false,
    source
  };
}

function streamRank(stream) {
  if (stream.type === "hls" && stream.variant === "modern") return 0;
  if (stream.type === "hls") return 1;
  return 2;
}

function subtitleTypeFromServerType(typeName) {
  if (typeName === "hsub") return "hardsub";
  if (typeName === "sub") return "softsub";
  return null;
}

async function extractEmbedSource(embedUrl) {
  if (!embedUrl) return null;
  try {
    const host = new URL(embedUrl).hostname.toLowerCase();
    const isMega = host.includes("megaplay") || host.includes("megacloud") || host.includes("rapid-cloud") || host.includes("hianimes") || host.includes("nexabloom");
    if (!isMega) return null;
    return await extractMegaPlayDetails(embedUrl, { userAgent: UA, referer: SPOOF_REF, cacheScripts: true,
      fetchImpl: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(9000) }) });
  } catch (e) {
    return null;
  }
}

export async function handleDownload(anilistId, audio = "sub", epNum = 1, ctx = {}) {
  // 1. Ultra-fast check in dedicated downloads database (< 1ms)
  const cached = getDownloadsFromDb(anilistId, epNum, audio);
  if (cached && cached.downloads?.length) {
    return jsonResponse(cached);
  }

  loadAnikotoDb();
  const idStr = String(anilistId);
  const candidate = ANIKOTO_DB.by_anilist?.[idStr] || ANIKOTO_DB.by_slug?.[idStr] || null;
  const media = ctx.media || await getMedia(anilistId).catch(() => null);
  const dbAnime = compatibleShow(candidate, media, ANIKOTO_DB.aniyan?.[idStr]) ? candidate : null;
  const malId = media?.idMal || dbAnime?.mal_id || null;

  let show = null;
  if (dbAnime?.show_id) {
    show = await inspectAnikotoCandidate({ slug: dbAnime.slug, showId: dbAnime.show_id, name: dbAnime.title });
  }
  if (!show && media) {
    show = await findAnikotoShow(media, ctx.anizip).catch(() => null);
  }
  if (!show) {
    return jsonResponse({ error: `Anime not found for AniList ID: ${anilistId}` }, 404);
  }

  const targetEp = show.episodes?.find((e) => e.number === Number(epNum));
  if (!targetEp) {
    return jsonResponse({ error: `Episode ${epNum} not found for show: ${show.title}` }, 404);
  }

  const targetMal = targetEp.malId || malId;
  const targetSlug = targetEp.slug;
  const targetTs = targetEp.timestamp;

  const downloads = [];
  if (targetMal && targetSlug && targetTs) {
    const mapperRes = await getJSON(`${MAPPER}/${targetMal}/${targetSlug}/${targetTs}`, { Referer: `${ANIKOTO}/` }).catch(() => null);
    if (mapperRes) {
      for (const [source, data] of Object.entries(mapperRes)) {
        if (source === "status") continue;
        const audioDl = data?.[audio]?.download;
        if (audioDl && typeof audioDl === "object") {
          for (const [quality, url] of Object.entries(audioDl)) {
            if (url && typeof url === "string") {
              downloads.push({
                quality,
                url,
                server: `${source} (Animepahe)`
              });
            }
          }
        }
      }
    }
  }

  if (downloads.length) {
    saveDownloadsToDb(anilistId, targetMal, show.title, epNum, audio, downloads);
  }

  return jsonResponse({
    provider: "anikoto",
    anilistId: parseInt(anilistId, 10),
    malId: targetMal ? parseInt(targetMal, 10) : null,
    title: show.title,
    episode: Number(epNum),
    audio,
    downloads,
    source: "live_fetch"
  });
}

export async function getEpisodes(anilistId, ctx = {}) {
  const media = ctx.media || await getMedia(anilistId);
  if (!media) throw new Error(`Could not resolve media for AniList ID: ${anilistId}`);

  const anizipRes = ctx.anizip ?? await getJSON(`${ANIZIP}?anilist_id=${anilistId}`).catch(() => null);
  const show = await findAnikotoShow(media, anizipRes);
  const sub = [];
  const dub = [];
  for (const row of show.episodes) {
    const num = row.number;
    const azEp = anizipRes?.episodes?.[String(num)] ?? {};
    const img = azEp.image || null;
    const desc = azEp.overview || azEp.summary || null;
    const airDate = azEp.airDate || azEp.airdate || null;

    const base = {
      number: num,
      title: row.title,
      duration: null,
      filler: false,
      uncensored: false,
      description: desc,
      image: img,
      airDate: airDate
    };

    if (row.hasSub) {
      sub.push({
        id: `watch/anikoto/${anilistId}/sub/anikoto-${num}`,
        ...base,
        audio: "sub"
      });
    }
    if (row.hasDub) {
      dub.push({
        id: `watch/anikoto/${anilistId}/dub/anikoto-${num}`,
        ...base,
        audio: "dub"
      });
    }
  }

  sub.sort((a, b) => a.number - b.number);
  dub.sort((a, b) => a.number - b.number);

  return {
    meta: {
      title: show.title,
      slug: show.slug,
      malId: show.malId,
      source: "anikoto"
    },
    episodes: { sub, dub }
  };
}

async function handleWatch(anilistId, audio, epNum, ctx = {}) {
  const id = Number(anilistId);
  const episode = Number(epNum);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(episode) || episode < 1 ||
      !["sub", "dub"].includes(audio)) return jsonResponse({ error: "Invalid episode request" }, 400);

  const key = [id, audio, episode].join(":");
  const data = await cachedHls(key, ctx.refresh, async () => {
    const db = readCatalog();
    const verified = db.aniyan?.[id];
    const legacy = db.by_anilist?.[id];
    const row = compatibleShow(legacy, ctx.media, verified) ? legacy : null;
    const old = row?.episodes_cache?.[audio + "_" + episode];
    const compatible = !verified || verified.slug === row?.slug;
    const saved = db.anikoto_embed_ids?.[key] ||
      verified?.episodes?.[episode]?.s_id ||
      (compatible && (embedId(old?.embed_url, audio) || old?.servers?.map(s => embedId(s.url, audio)).find(Boolean)));
    let malId = ctx.media?.idMal || verified?.mal_id || row?.mal_id || null;
    const result = await resolveHls({
      id, episode, audio, saved, refresh: ctx.refresh,
      mal: async () => {
        if (!malId) malId = (await getMedia(id))?.idMal;
        return malId;
      },
      scrape: async () => {
        const response = await scrapeWatch(id, audio, episode, ctx);
        return { scraped: await response.json(), status: response.status };
      }
    });
    if (result.scraped) {
      if (result.status !== 200) return { error: result.scraped.error, status: result.status };
      const stream = result.scraped.streams.find(s => s.type === "hls");
      const sid = embedId(stream?.embedUrl, audio);
      if (sid && sid !== db.anikoto_embed_ids?.[key]) {
        await updateCatalog(latest => ({ ...latest,
          anikoto_embed_ids: { ...latest.anikoto_embed_ids, [key]: sid }
        })).catch(err => console.warn("[anikoto] embed ID write", err.message));
      }
      return result.scraped;
    }
    const { link, source, details, kind } = result;
    const server = "MegaPlay";
    const referer = "https://megaplay.buzz/";
    const subtitles = (details.tracks || []).filter(t => t?.file && t.kind !== "thumbnails")
      .map(t => mapTrack(t, server));
    const proxied = "/proxy?" + new URLSearchParams({ url: source.url, ref: referer });
    const { intro, outro } = details;
    const stream = { type: "hls", url: source.url, proxied_url: proxied, server, embedUrl: link,
      referer, variant: source.variant, subtitles, intro, outro, priority: 5, isActive: true };
    const skip_data = intro || outro ? {
      intro: [intro?.start || 0, intro?.end || 0], outro: [outro?.start || 0, outro?.end || 0]
    } : null;
    return {
      anilistId: id, malId: malId || null, episode, audio, source: "megaplay-" + kind,
      embed_url: link, stream_url: source.url, proxied_stream_url: proxied,
      servers: [{ name: server, type: audio, url: link, skip_data }],
      streams: [stream, { type: "embed", url: link, server, referer, priority: 4, isActive: false }],
      subtitles, intro, outro, downloads: getDownloadsFromDb(id, episode, audio)?.downloads || [],
      headers: { "User-Agent": UA, Referer: referer }
    };
  });
  if (data.error) return jsonResponse({ error: data.error }, data.status);
  if (!data.streams.some(s => s.type === "hls") && !ctx.allowEmbed) {
    return jsonResponse({ error: "No playable Anikoto HLS playlist" }, 502);
  }
  return jsonResponse(data);
}

async function scrapeWatch(anilistId, audio, epNum, ctx) {
  const media = ctx.media || await getMedia(anilistId).catch(() => null) || await partnerMedia(Number(anilistId));
  if (!media) return jsonResponse({ error: "Could not resolve AniList media" }, 404);
  const db = readCatalog();
  const legacy = db.by_anilist?.[anilistId];
  const malIdNum = media.idMal || (compatibleShow(legacy, media, db.aniyan?.[anilistId]) ? legacy.mal_id : null);

  // FALLBACK: Classic Anikoto search and scraping pipeline
  const show = await findAnikotoShow(media, ctx.anizip);
  const targetEp = show.episodes.find((episode) => episode.number === Number(epNum) && episode[audio === "sub" ? "hasSub" : "hasDub"]);

  if (!targetEp?.ids || (media.idMal && targetEp.malId && Number(media.idMal) !== targetEp.malId)) {
    return jsonResponse({ error: `Episode ${epNum} not found for show: ${show.title}` }, 404);
  }

  const fallbackMalId = targetEp.malId || malIdNum;

  const [serverDataRes, mapperRes] = await Promise.allSettled([
    getJSON(`${ANIKOTO}/ajax/server/list?servers=${encodeURIComponent(targetEp.ids)}`, {
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${ANIKOTO}/`
    }),
    (targetEp.malId && targetEp.slug && targetEp.timestamp)
      ? getJSON(`${MAPPER}/${targetEp.malId}/${targetEp.slug}/${targetEp.timestamp}`, { Referer: `${ANIKOTO}/` })
      : Promise.resolve(null)
  ]);

  const serverData = serverDataRes.status === "fulfilled" ? serverDataRes.value : null;
  const mapperData = mapperRes.status === "fulfilled" ? mapperRes.value : null;

  const serverHtml = serverData?.result || "";
  const serverItems = [];
  const downloadItems = [];

  const typeRe = /<div class="type" data-type="([^"]+)">([\s\S]*?)<\/ul>\s*<\/div>/g;
  let typeM;
  while ((typeM = typeRe.exec(serverHtml)) !== null) {
    const typeName = typeM[1];
    for (const li of typeM[2].matchAll(/<li\s+([^>]*data-link-id[^>]*)>([\s\S]*?)<\/li>/g)) {
      const linkId = li[1].match(/data-link-id="([^"]+)"/)?.[1];
      const name = li[2].replace(/<[^>]+>/g, "").trim();
      if (!linkId) continue;

      if (typeName === "dl" || name.toLowerCase().includes("download") || name.toLowerCase().includes("kiwi")) {
        downloadItems.push({ linkId, name });
      } else if (typeName === audio || (audio === "sub" && typeName === "hsub")) {
        serverItems.push({ linkId, name, serverType: typeName, subtitleType: subtitleTypeFromServerType(typeName) });
      }
    }
  }

  if (mapperData) {
    for (const [sKey, sObj] of Object.entries(mapperData)) {
      if (sKey === "status") continue;
      const cleanName = sKey.replace(/[-_]+$/, "").trim();
      if (sObj?.[audio]?.url) {
        serverItems.push({
          linkId: sObj[audio].url,
          name: cleanName,
          serverType: audio,
          subtitleType: subtitleTypeFromServerType(audio)
        });
      }
      if (sObj?.[audio]?.download) {
        for (const [dLabel, dUrl] of Object.entries(sObj[audio].download)) {
          if (dUrl && typeof dUrl === "string") {
            downloadItems.push({ url: dUrl, name: cleanName });
          }
        }
      }
    }
  }

  const serverSeen = new Set();
  const uniqueServerItems = [];
  for (const item of serverItems) {
    const serverKey = `${item.name}:${item.subtitleType || item.serverType || audio}`;
    if (serverSeen.has(serverKey)) continue;
    serverSeen.add(serverKey);
    uniqueServerItems.push(item);
  }

  // Parallel resolve all servers and downloads simultaneously
  const [resolvedServers, resolvedDownloads] = await Promise.all([
    Promise.allSettled(
      uniqueServerItems.map(async (item) => {
        const resolved = item.linkId.startsWith("http")
          ? { result: { url: item.linkId } }
          : await getJSON(`${ANIKOTO}/ajax/server?get=${encodeURIComponent(item.linkId)}`, {
              "X-Requested-With": "XMLHttpRequest",
              Referer: `${ANIKOTO}/`
            }).catch(() => null);

        const embedUrl = resolved?.result?.url;
        if (!embedUrl) return null;

        let serverIntro = { start: 0, end: 0 };
        let serverOutro = { start: 0, end: 0 };

        if (resolved?.result?.skip_data?.intro?.length === 2) {
          const [s, e] = resolved.result.skip_data.intro;
          if (s || e) serverIntro = { start: Number(s) || 0, end: Number(e) || 0 };
        }
        if (resolved?.result?.skip_data?.outro?.length === 2) {
          const [s, e] = resolved.result.skip_data.outro;
          if (s || e) serverOutro = { start: Number(s) || 0, end: Number(e) || 0 };
        }

        const hlsSources = [];

        if (embedUrl.includes("#aHR0c")) {
          const b64 = embedUrl.split("#")[1];
          try {
            const decodedUrl = atob(b64);
            if (decodedUrl.includes(".m3u8")) {
              hlsSources.push({ url: decodedUrl, variant: null });
            }
          } catch (e) {}
        }

        const extracted = await extractEmbedSource(embedUrl);
        const itemSubs = [];

        if (extracted?.sources?.length) {
          for (const source of extracted.sources) {
            if (!hlsSources.some((s) => s.url === source.url)) hlsSources.push(source);
          }

          for (const t of extracted.tracks ?? []) {
            itemSubs.push(mapTrack(t, item.name));
          }

          if (extracted.intro?.start || extracted.intro?.end) {
            serverIntro = { start: Number(extracted.intro.start) || 0, end: Number(extracted.intro.end) || 0 };
          }
          if (extracted.outro?.start || extracted.outro?.end) {
            serverOutro = { start: Number(extracted.outro.start) || 0, end: Number(extracted.outro.end) || 0 };
          }
        }

        return {
          item,
          embedUrl,
          hlsSources,
          itemSubs,
          serverIntro,
          serverOutro,
          origin: extracted?.origin
        };
      })
    ),

    Promise.allSettled(
      downloadItems.slice(0, 4).map(async (dl) => {
        let dlUrl = dl.url;
        if (!dlUrl && dl.linkId) {
          const resolved = await getJSON(`${ANIKOTO}/ajax/server?get=${encodeURIComponent(dl.linkId)}`, {
            "X-Requested-With": "XMLHttpRequest",
            Referer: `${ANIKOTO}/`
          }).catch(() => null);
          dlUrl = resolved?.result?.url;
        }
        return dlUrl ? { url: dlUrl, label: dl.name } : null;
      })
    )
  ]);

  const streams = [];
  const subtitles = [];
  const subSeen = new Set();

  for (const res of resolvedServers) {
    if (res.status !== "fulfilled" || !res.value) continue;
    const { item, embedUrl, hlsSources, itemSubs, serverIntro, serverOutro, origin } = res.value;

    for (const sub of itemSubs) {
      if (!subSeen.has(sub.url)) {
        subSeen.add(sub.url);
        subtitles.push(sub);
      }
    }

    if (hlsSources.length) {
      for (const source of hlsSources) {
        const ref = origin ? `${origin}/` : `${new URL(embedUrl).origin}/`;
        const streamObj = {
          url: source.url,
          proxied_url: `/proxy?url=${encodeURIComponent(source.url)}&ref=${encodeURIComponent(ref)}`,
          type: "hls",
          server: item.name,
          embedUrl,
          referer: ref,
          subtitles: itemSubs,
          priority: streams.length ? 4 : 5,
          isActive: streams.length === 0
        };
        if (item.subtitleType) streamObj.subtitleType = item.subtitleType;
        if (source.variant) streamObj.variant = source.variant;
        if (serverIntro.start || serverIntro.end) streamObj.intro = serverIntro;
        if (serverOutro.start || serverOutro.end) streamObj.outro = serverOutro;
        streams.push(streamObj);
      }
      streams.push({
        url: embedUrl,
        type: "embed",
        server: item.name,
        referer: `${new URL(embedUrl).origin}/`,
        priority: 4,
        isActive: false
      });
      if (item.subtitleType) streams[streams.length - 1].subtitleType = item.subtitleType;
    } else {
      const streamObj = {
        url: embedUrl,
        type: "embed",
        server: item.name,
        referer: `${new URL(embedUrl).origin}/`,
        priority: 4,
        isActive: streams.length === 0
      };
      if (item.subtitleType) streamObj.subtitleType = item.subtitleType;
      if (serverIntro.start || serverIntro.end) streamObj.intro = serverIntro;
      if (serverOutro.start || serverOutro.end) streamObj.outro = serverOutro;
      streams.push(streamObj);
    }
  }

  const allServers = [];
  for (const res of resolvedServers) {
    if (res.status === "fulfilled" && res.value?.embedUrl) {
      allServers.push({
        name: res.value.item.name,
        type: res.value.item.serverType || audio,
        url: res.value.embedUrl,
        skip_data: (res.value.serverIntro?.end || res.value.serverOutro?.start) ? {
          intro: [res.value.serverIntro.start, res.value.serverIntro.end],
          outro: [res.value.serverOutro.start, res.value.serverOutro.end]
        } : null
      });
    }
  }

  const downloads = [];
  const dlSeen = new Set();
  for (const res of resolvedDownloads) {
    if (res.status === "fulfilled" && res.value && !dlSeen.has(res.value.url)) {
      dlSeen.add(res.value.url);
      downloads.push(res.value);
    }
  }

  const structuredDownloads = [];
  if (mapperData) {
    for (const [sKey, sObj] of Object.entries(mapperData)) {
      if (sKey === "status") continue;
      const cleanName = sKey.replace(/[-_]+$/, "").trim();
      const audioDl = sObj?.[audio]?.download;
      if (audioDl && typeof audioDl === "object") {
        for (const [quality, dUrl] of Object.entries(audioDl)) {
          if (dUrl && typeof dUrl === "string") {
            structuredDownloads.push({
              quality,
              url: dUrl,
              server: `${cleanName} (Animepahe)`
            });
          }
        }
      }
    }
  }

  const finalDownloads = structuredDownloads.length ? structuredDownloads : downloads;
  if (finalDownloads.length) {
    saveDownloadsToDb(anilistId, fallbackMalId, show.title, epNum, audio, finalDownloads);
  }

  const checks = new Map();
  const valid = await Promise.all(streams.map(async s => {
    if (s.type !== "hls") return true;
    const key = JSON.stringify([s.url, s.referer]);
    if (!checks.has(key)) checks.set(key, validatePlaylist(s.url, s.referer).catch(() => false));
    const selected = await checks.get(key);
    if (selected && selected !== s.url) {
      s.url = selected;
      s.proxied_url = "/proxy?" + new URLSearchParams({ url: selected, ref: s.referer });
    }
    return Boolean(selected);
  }));
  for (let i = streams.length - 1; i >= 0; i--) if (!valid[i]) streams.splice(i, 1);
  streams.sort((left, right) => streamRank(left) - streamRank(right));
  streams.forEach((stream, index) => {
    stream.priority = index === 0 ? 5 : 4;
    stream.isActive = index === 0;
  });

  const topStream = streams.find((s) => s.type === "hls") || streams[0];
  const topEmbed = topStream?.embedUrl || streams.find((s) => s.type === "embed")?.url || null;

  const resultData = {
    source: "anikoto-site",
    anilistId: parseInt(anilistId),
    malId: fallbackMalId,
    episode: epNum,
    audio,
    embed_url: topEmbed,
    stream_url: topStream?.url || null,
    proxied_stream_url: topStream?.proxied_url || topStream?.url || null,
    servers: allServers,
    streams,
    subtitles,
    downloads: finalDownloads,
    headers: {
      "User-Agent": UA,
      "Referer": streams[0]?.referer || "https://anikototv.to/"
    }
  };

  return jsonResponse(resultData);
}

export async function handleEmbedHtml(anilistId, audio = "sub", epNum = 1) {
  const watchResp = await handleWatch(anilistId, audio, epNum, { allowEmbed: true });
  const data = await watchResp.json();
  const embed = data.embed_url || data.stream_url;
  if (!embed) {
    return new Response(`<h3>Embed stream not found</h3>`, {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Anikoto Player - Episode ${epNum}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { width: 100%; height: 100%; overflow: hidden; background: #000; }
    iframe { width: 100%; height: 100%; border: none; }
  </style>
</head>
<body>
  <iframe
    src="${embed}"
    allowfullscreen="true"
    webkitallowfullscreen="true"
    mozallowfullscreen="true"
    allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
    referrerpolicy="origin"
  ></iframe>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=600",
    },
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }
  });
}

async function handleStream(anilistId, audio, epNum, env, refresh) {
  const watchResp = await handleWatch(anilistId, audio, epNum, { refresh });
  if (!watchResp.ok) return watchResp;
  const data = await watchResp.json();
  const target = data.proxied_stream_url || data.stream_url;
  if (!target) return jsonResponse({ error: "Stream not found" }, 404);
  return new Response(null, {
    status: 302,
    headers: {
      "Location": await signProxyUrl(target, env?.PROXY_SECRET || process.env.PROXY_SECRET),
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store"
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,OPTIONS",
          "Access-Control-Allow-Headers": "*"
        }
      });
    }
    try {
      let m = path.match(/^\/watch\/anikoto\/(\d+)\/(sub|dub)\/anikoto-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], parseInt(m[3]), { refresh: url.searchParams.get("refresh") === "1" });

      m = path.match(/^\/download\/anikoto\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
      if (m) return await handleDownload(m[1], m[2], parseInt(m[3], 10));

      m = path.match(/^\/download\/anikoto\/(\d+)\/(\d+)\/?$/);
      if (m) return await handleDownload(m[1], "sub", parseInt(m[2], 10));

      m = path.match(/^\/embed\/anikoto\/(\d+)\/(sub|dub)\/(?:anikoto-)?(\d+)\/?$/);
      if (m) return await handleEmbedHtml(m[1], m[2], parseInt(m[3]));

      m = path.match(/^\/embed\/anikoto\/(\d+)\/(\d+)\/?$/);
      if (m) return await handleEmbedHtml(m[1], "sub", parseInt(m[2]));

      m = path.match(/^\/stream\/anikoto\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
      if (m) return await handleStream(m[1], m[2], parseInt(m[3]), env, url.searchParams.get("refresh") === "1");

      m = path.match(/^\/episodes\/anikoto\/(\d+)\/?$/);
      if (m) {
        const data = await getEpisodes(parseInt(m[1]));
        return jsonResponse(data);
      }
      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      const status = err.message?.match(/^HTTP (\d{3})/);
      const reason = status ? "Anikoto HTTP " + status[1] :
        /timeout|abort/i.test(err.name) ? "Anikoto timeout" :
        /No confident/.test(err.message) ? "Anikoto mapping unavailable" : "Anikoto request failed";
      return jsonResponse({ error: reason }, 502);
    }
  }
};
