import { getMedia } from "../core/anilist.js";
import { wreqFetch } from "../core/wreq.js";

const API_BASE = "https://api.strm.cx";
const PLAYER_BASE = "https://strm.cx";
const REFERER = "https://strm.cx/";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
      ...extraHeaders,
    },
  });
}

function proxyUrl(targetUrl) {
  return `/proxy?url=${encodeURIComponent(targetUrl)}&ref=${encodeURIComponent(REFERER)}&origin=${encodeURIComponent(PLAYER_BASE)}`;
}

async function smartFetch(url, headers = {}, timeoutMs = 12000) {
  const reqHeaders = {
    "User-Agent": UA,
    ...headers,
  };
  try {
    return await wreqFetch(url, {
      session: "strmcx",
      headers: reqHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return await fetch(url, {
      headers: reqHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
}

/**
 * Check playable tracks for an AniList episode via api.strm.cx.
 * Deliberately omits Origin/Referer headers as required by api.strm.cx.
 */
async function checkAvailability(anilistId, epNum) {
  const url = `${API_BASE}/v1/availability?anilist_id=${encodeURIComponent(anilistId)}&episode_number=${encodeURIComponent(epNum)}`;
  const res = await smartFetch(url, { "Accept": "application/json" }, 10000);
  if (!res.ok) {
    throw new Error(`StrmCX availability HTTP ${res.status}`);
  }
  const data = await res.json();
  return {
    available: Boolean(data?.available),
    tracks: Array.isArray(data?.tracks) ? data.tracks : [],
  };
}

/**
 * Fetch a strm.cx player page and parse the embedded #strmcx-stream JSON payload.
 */
async function extractTrackStream(anilistId, epNum, track) {
  const pageUrl = `${PLAYER_BASE}/stream/anilist/${encodeURIComponent(anilistId)}/${epNum}/${encodeURIComponent(track)}`;
  const res = await smartFetch(
    pageUrl,
    { "Accept": "text/html,application/xhtml+xml" },
    12000
  );
  if (!res.ok) {
    throw new Error(`StrmCX stream HTTP ${res.status} (${track})`);
  }
  const html = await res.text();
  const match = html.match(/<script[^>]*id=["']strmcx-stream["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) {
    throw new Error(`StrmCX stream payload missing (${track})`);
  }
  const payload = JSON.parse(match[1]);
  if (!payload?.src) {
    throw new Error(`StrmCX stream src missing (${track})`);
  }

  const subtitles = Array.isArray(payload.tracks)
    ? payload.tracks
        .filter((t) => t?.file)
        .map((t) => ({
          url: t.file,
          proxied_url: proxyUrl(t.file),
          label: t.label || t.lang || "Subtitle",
          lang: t.lang || "",
          kind: t.kind || "subtitles",
          default: Boolean(t.default),
        }))
    : [];

  return {
    track,
    pageUrl,
    m3u8Url: payload.src,
    srcType: payload.src_type || "application/x-mpegurl",
    subtitles,
    thumbnails: payload.thumbnails || null,
  };
}

function trackMeta(track) {
  switch (track) {
    case "ssub":
      return { server: "StrmCX (Soft Sub)", priority: 8 };
    case "hsub":
      return { server: "StrmCX (Hard Sub)", priority: 7 };
    case "dub":
      return { server: "StrmCX (Dub)", priority: 8 };
    default:
      return { server: "StrmCX", priority: 6 };
  }
}

export async function handleWatch(id, audio = "sub", ep = 1) {
  const anilistId = Number(id);
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return json({ error: `Invalid AniList ID for StrmCX: ${id}` }, 400);
  }
  const epNum = Math.max(1, parseInt(ep, 10) || 1);
  const requestedAudio = audio === "dub" ? "dub" : "sub";

  let availability = { available: false, tracks: [] };
  try {
    availability = await checkAvailability(anilistId, epNum);
  } catch (err) {
    return json({ error: err.message }, 502);
  }

  if (!availability.available || availability.tracks.length === 0) {
    return json(
      { error: `Episode ${epNum} not available on StrmCX for AniList ID ${anilistId}` },
      404
    );
  }

  let targetTracks;
  if (requestedAudio === "dub") {
    if (!availability.tracks.includes("dub")) {
      return json(
        {
          error: `Dub not available on StrmCX for AniList ${anilistId} episode ${epNum}`,
          available_tracks: availability.tracks,
        },
        404
      );
    }
    targetTracks = ["dub"];
  } else {
    targetTracks = ["ssub", "hsub"].filter((t) => availability.tracks.includes(t));
    if (targetTracks.length === 0) {
      targetTracks = ["sub"];
    }
  }

  const settled = await Promise.allSettled(
    targetTracks.map((t) => extractTrackStream(anilistId, epNum, t))
  );

  const streams = [];
  let primarySubtitles = [];
  let primaryThumbnails = null;
  let primaryEmbedUrl = null;

  for (const res of settled) {
    if (res.status !== "fulfilled") continue;
    const item = res.value;
    const meta = trackMeta(item.track);

    if (!primaryEmbedUrl) primaryEmbedUrl = item.pageUrl;
    if (primarySubtitles.length === 0 && item.subtitles.length > 0) {
      primarySubtitles = item.subtitles;
    }
    if (!primaryThumbnails && item.thumbnails) {
      primaryThumbnails = item.thumbnails;
    }

    streams.push({
      url: item.m3u8Url,
      proxied_url: proxyUrl(item.m3u8Url),
      type: "hls",
      server: meta.server,
      track: item.track,
      referer: REFERER,
      headers: {
        Referer: REFERER,
        Origin: PLAYER_BASE,
      },
      quality: "auto",
      subtitles: item.subtitles,
      priority: meta.priority,
      isActive: false,
    });
  }

  if (streams.length === 0) {
    const firstErr = settled.find((r) => r.status === "rejected")?.reason?.message;
    return json(
      { error: firstErr || `Failed to extract StrmCX stream for ${anilistId} ep ${epNum}` },
      502
    );
  }

  streams.sort((a, b) => b.priority - a.priority);
  streams[0].isActive = true;

  if (primaryEmbedUrl) {
    streams.push({
      url: primaryEmbedUrl,
      type: "embed",
      server: "StrmCX Player",
      referer: REFERER,
      quality: "auto",
      priority: 2,
      isActive: false,
    });
  }

  return json({
    provider: "strmcx",
    anilistId,
    episode: epNum,
    audio: requestedAudio,
    available_tracks: availability.tracks,
    embed_url: primaryEmbedUrl,
    url: streams[0].url,
    proxied_url: streams[0].proxied_url,
    subtitles: primarySubtitles,
    thumbnails: primaryThumbnails,
    streams,
  });
}

export async function getEpisodes(id, ctx = null) {
  const anilistId = Number(id);
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return { error: `Invalid AniList ID for StrmCX: ${id}` };
  }

  let media = ctx?.media || null;
  if (!media) {
    try {
      media = await getMedia(anilistId);
    } catch {}
  }

  const total =
    media?.nextAiringEpisode?.episode
      ? Math.max(1, media.nextAiringEpisode.episode - 1)
      : media?.episodes || 1;

  const episodes = [];
  for (let i = 1; i <= total; i++) {
    episodes.push({
      id: `strmcx-${i}`,
      episode: i,
      title: `Episode ${i}`,
      has_sub: true,
      has_dub: true,
    });
  }

  return {
    provider: "strmcx",
    anilistId,
    name: media?.title?.english || media?.title?.romaji || String(anilistId),
    totalEpisodes: episodes.length,
    episodes,
  };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,OPTIONS",
          "Access-Control-Allow-Headers": "*",
        },
      });
    }

    try {
      let m = url.pathname.match(/^\/watch\/strmcx\/(\d+)\/(sub|dub)\/(?:strmcx-)?(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);

      m = url.pathname.match(/^\/watch\/strmcx\/(\d+)\/(\d+)\/?$/);
      if (m) return await handleWatch(m[1], "sub", m[2]);

      m = url.pathname.match(/^\/episodes\/strmcx\/(\d+)\/?$/);
      if (m) {
        const epData = await getEpisodes(m[1]);
        return json(epData, epData.error ? 400 : 200);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};
