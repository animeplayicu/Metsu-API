/**
 * Downloads Aggregator (Pahe via mapper.nekostream.site + ReAnime FlixCloud /d/)
 * Non-expiring download links with 30-day smartcache + Cloudflare CDN cache support.
 */
import { getMedia } from "./anilist.js";
import { getAsync, setAsync, isFresh } from "./smartcache.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;
export const ONE_MONTH_SEC = 2592000;

const QUALITY_ORDER = { "1080p": 1080, "720p": 720, "480p": 480, "360p": 360 };

async function fetchJsonSafe(url, timeoutMs = 8000) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function extractQuality(label) {
  const m = String(label || "").match(/(1080p|720p|480p|360p)/i);
  return m ? m[1].toLowerCase() : "";
}

async function fetchAnisnatchDownloads(malId, epNum, requestedAudio) {
  if (!malId || !/^\d+$/.test(String(malId))) return { items: [], qualities: [] };
  const res = await fetch(`https://dl.anisnatch.ru/anime/${encodeURIComponent(malId)}/${epNum}`, {
    headers: { "User-Agent": UA, Accept: "text/html" },
    signal: AbortSignal.timeout(6500),
  });
  if (!res.ok) throw new Error(`AniSnatch HTTP ${res.status}`);
  const html = await res.text();

  const matches = [...html.matchAll(/<a[^>]+href=["']([^"']*\/pahe\/[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  if (!matches.length) return { items: [], qualities: [] };

  const parsed = matches.map((m) => {
    const code = m[1].split("/pahe/").pop()?.replace(/^\/+|\/+$/g, "") || "";
    const href = code ? `https://pahe.nekostream.site/${code}` : (m[1].startsWith("http") ? m[1] : `https://dl.anisnatch.ru${m[1]}`);
    const rawText = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const cleanText = rawText.replace(/^#\s*/, "").replace(/\[\s*\]/g, "eng").replace(/\s+/g, " ").trim();
    const isDub = /\beng\b/i.test(cleanText) || /\bdub\b/i.test(cleanText);
    const track = isDub ? "dub" : "sub";
    const quality = extractQuality(cleanText) || "720p";
    const name = isDub && !/^dub\b/i.test(cleanText)
      ? `DUB - ${cleanText.replace(/\s+eng$/i, "")} Eng`
      : cleanText;
    return {
      name,
      quality,
      server: "pahe",
      audio: track,
      link: href,
    };
  });

  const order = requestedAudio === "dub" ? ["dub", "sub"] : ["sub", "dub"];
  const sorted = [];
  const qualities = new Set();
  for (const track of order) {
    const group = parsed
      .filter((x) => x.audio === track)
      .sort((a, b) => (QUALITY_ORDER[b.quality] || 0) - (QUALITY_ORDER[a.quality] || 0));
    for (const item of group) {
      qualities.add(item.quality);
      sorted.push(item);
    }
  }

  return { items: sorted, qualities: [...qualities] };
}

async function fetchPaheDownloads(malId, epNum, requestedAudio) {
  try {
    const ani = await fetchAnisnatchDownloads(malId, epNum, requestedAudio);
    if (ani.items.length) return ani;
  } catch {}

  if (!malId || !/^\d+$/.test(String(malId))) return { items: [], qualities: [] };
  const ts = Math.floor(Date.now() / 1000);
  const data = await fetchJsonSafe(`https://mapper.nekostream.site/api/mal/${encodeURIComponent(malId)}/${epNum}/${ts}`);
  const kiwi = data?.Kiwi;
  if (!kiwi || typeof kiwi !== "object") return { items: [], qualities: [] };

  const order = requestedAudio === "dub" ? ["dub", "sub"] : ["sub", "dub"];
  const items = [];
  const qualities = new Set();

  for (const track of order) {
    const dlMap = kiwi[track]?.download;
    if (!dlMap || typeof dlMap !== "object") continue;

    const entries = Object.entries(dlMap)
      .filter(([, link]) => typeof link === "string" && link.startsWith("http"))
      .sort(([qa], [qb]) => (QUALITY_ORDER[qb.toLowerCase()] || 0) - (QUALITY_ORDER[qa.toLowerCase()] || 0));

    for (const [quality, link] of entries) {
      qualities.add(quality);
      const label = track === "dub"
        ? `DUB - Pahe · ${quality} Eng`
        : `Pahe · ${quality}`;
      items.push({
        name: label,
        quality,
        server: "pahe",
        audio: track,
        link,
      });
    }
  }

  return {
    items,
    qualities: [...qualities],
  };
}

async function fetchFlixCloudDownload(anilistId, epNum, requestedAudio) {
  const targetUrl = `https://reanime.cz/api/flix/${encodeURIComponent(anilistId)}/${epNum}`;
  let data = null;
  try {
    data = await fetchJsonSafe(targetUrl, 7000);
  } catch {
    data = await fetchJsonSafe(`https://anivexa-proxy.apiplay.workers.dev/?url=${encodeURIComponent(targetUrl)}`, 8000);
  }

  const servers = Array.isArray(data?.servers) ? data.servers : [];
  if (!servers.length) return null;

  const byAudio = servers.filter((s) => String(s.dataType || "").toLowerCase() === requestedAudio);
  const pool = byAudio.length ? byAudio : servers;
  const preferred =
    pool.find((s) => String(s.dataLink || "").includes("v=2") || String(s.serverName || "").toUpperCase() === "HD-2") ||
    pool.find((s) => String(s.serverName || "").toUpperCase() === "HD-1") ||
    pool[0];

  if (!preferred?.dataLink) return null;

  let dlUrl = String(preferred.dataLink).replace("/e/", "/d/");
  try {
    const u = new URL(dlUrl);
    if (!u.searchParams.has("v")) u.searchParams.set("v", "2");
    if (requestedAudio === "dub") u.searchParams.set("a", "1");
    else u.searchParams.delete("a");
    dlUrl = u.toString();
  } catch {}

  const hasSub = servers.some((s) => String(s.dataType || "").toLowerCase() === "sub");
  const hasDub = servers.some((s) => String(s.dataType || "").toLowerCase() === "dub");
  const audioLabel = (hasSub && hasDub) ? "sub/dub" : (hasDub ? "dub" : "sub");
  const flixName = (hasSub && hasDub)
    ? "FlixCloud · (Sub/Dub)"
    : `FlixCloud · (${audioLabel === "dub" ? "Dub" : "Sub"})`;

  return {
    name: flixName,
    quality: "Multi",
    server: "flixcloud",
    audio: audioLabel,
    link: dlUrl,
  };
}

/**
 * Fetch normalized download links for an anime episode.
 * @param {string|number} anilistId
 * @param {string|number} epNum
 * @param {string} audio - 'sub' | 'dub'
 */
export async function getEpisodeDownloads(anilistId, epNum = 1, audio = "sub") {
  const track = String(audio || "sub").toLowerCase() === "dub" ? "dub" : "sub";
  const ep = Number(epNum) || 1;
  const cacheKey = `downloads:v7:${anilistId}:${track}:${ep}`;

  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) {
    return { ...cached.data, cache: "HIT" };
  }

  const media = await getMedia(anilistId).catch(() => null);
  const malId = media?.idMal || anilistId;

  const [paheRes, flixRes] = await Promise.allSettled([
    fetchPaheDownloads(malId, ep, track),
    fetchFlixCloudDownload(anilistId, ep, track),
  ]);

  const downloads = [];
  const qualities = [];

  if (paheRes.status === "fulfilled" && paheRes.value?.items?.length) {
    downloads.push(...paheRes.value.items);
    qualities.push(...paheRes.value.qualities);
  }
  if (flixRes.status === "fulfilled" && flixRes.value) {
    downloads.push(flixRes.value);
  }

  const payload = {
    anilistId: Number(anilistId) || anilistId,
    malId: Number(malId) || malId,
    episode: ep,
    audio: track,
    qualities,
    downloads,
  };

  if (downloads.length > 0) {
    await setAsync(cacheKey, payload, ONE_MONTH_MS);
  }

  return { ...payload, cache: "MISS" };
}
