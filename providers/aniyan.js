import { failureSummary } from "../core/provider-request.js";
import { catalog, aniyanData, failure } from "../core/aniyan-catalog.js";
import { extractMegaPlayDetails } from "../extractors/megaplay.js";
import { fetchWithCfFallback, validatePlaylist, expiredMedia, resolveFresh } from "./anikoto-hls.js";
import { signProxyUrl } from "../proxy/_worker.js";

const ref = "https://megaplay.buzz/";
const pending = new Map();
const cache = new Map();
const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
const json = (body, status = 200) => Response.json(body, { status, headers });
const proxied = url => "/proxy?" + new URLSearchParams({ url, ref });

export async function getEpisodes(id, ctx = {}) {
  const row = await catalog(id, ctx);
  const episodes = { sub: [], dub: [] };
  for (const [number, ep] of Object.entries(row.episodes)) {
    for (const audio of ["sub", "dub"]) {
      if (!ep[audio]) continue;
      episodes[audio].push({
        id: "watch/aniyan/" + id + "/" + audio + "/aniyan-" + number,
        number: Number(number), audio, title: ep.title, chapter_id: ep.chapter_id, s_id: ep.s_id
      });
    }
  }
  return { meta: { source: "aniyan", title: row.title, slug: row.slug,
    anilistId: row.anilist_id, malId: row.mal_id }, episodes };
}

async function downloads(row, audio, episode, ep) {
  const items = [];
  if (ep.updated_at) {
    const path = [row.mal_id, episode, ep.updated_at].join("/");
    const r = await fetch("https://mapper.nekostream.site/api/mal/" + path, {
      headers: { Referer: "https://aniyan.to/" }, signal: AbortSignal.timeout(10000)
    });
    if (!r.ok && r.status !== 404) throw failure(502, "Download mapper unavailable");
    if (r.ok) for (const [server, data] of Object.entries(await r.json())) {
      for (const [quality, url] of Object.entries(data?.[audio]?.download || {})) {
        if (typeof url === "string" && /^https?:\/\//.test(url)) items.push({ server, quality, url });
      }
    }
  }
  return { provider: "aniyan", anilistId: row.anilist_id, malId: row.mal_id,
    episode, audio, downloads: items };
}

async function extract(server, signal) {
  const details = await extractMegaPlayDetails(server.link, {
    cacheScripts: true,
    fetchImpl: (url, options) => fetchWithCfFallback(url, { ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]) })
  });
  const source = await Promise.any(details.sources.map(async source => {
    return { ...source, url: await validatePlaylist(source.url, ref, signal) };
  }));
  const subtitles = details.tracks.filter(t => t?.file && t.kind !== "thumbnails").map(t => ({
    label: t.label || "English", url: t.file, proxied_url: proxied(t.file), default: !!t.default
  }));
  const stream = { type: "hls", server: server.name, url: source.url,
    proxied_url: proxied(source.url), embedUrl: server.link, referer: ref, subtitles };
  return { server: server.name, stream_url: source.url, proxied_stream_url: stream.proxied_url,
    embed_url: server.link, streams: [stream], subtitles, intro: details.intro, outro: details.outro,
    referer: ref, headers: { Referer: ref } };
}

async function resolve(row, audio, episode, ep) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
  const base = ref + "stream/s-2/" + ep.s_id + "/" + audio;
  let servers = ep.s_id ? [
    { name: "HD-1", link: base + "?s=tcdn" }, { name: "HD-2", link: base + "?s=bcdn" }
  ] : [];
  const tried = new Set();
  const reasons = new Set();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) {
        const data = await aniyanData("servers?chapter=" + ep.chapter_id);
        if (Number(data?.chapter_id) !== ep.chapter_id) break;
        servers = (data.servers?.[audio] || []).filter(s =>
          /^https:\/\/megaplay\.buzz\/stream\//.test(s.link) && !tried.has(s.link));
      }
      if (!servers.length) continue;
      for (const s of servers) tried.add(s.link);
      try {
        const result = await Promise.any(servers.map(s => resolveFresh(() => extract(s, signal), signal)));
        return { provider: "aniyan", anilistId: row.anilist_id, malId: row.mal_id,
          episode, audio, servers, ...result };
      } catch (err) {
        if (!(err instanceof AggregateError)) throw err;
        reasons.add(failureSummary(err));
        if (signal.aborted) break;
      }
    }
    console.warn("[meg] failed", row.anilist_id, episode, audio, signal.aborted ? "timeout" : [...reasons].join("; ") || "no servers");
    throw failure(502, "No playable AniYan playlist");
  } finally {
    controller.abort();
  }
}

async function watch(row, audio, episode, ep, refresh) {
  const key = [row.anilist_id, audio, episode, ep.chapter_id, ep.s_id].join(":");
  const hit = cache.get(key);
  if (!refresh && hit?.until > Date.now() && !expiredMedia(hit.value.stream_url)) return hit.value;
  if (!pending.has(key)) {
    cache.delete(key);
    const start = Date.now();
    pending.set(key, resolve(row, audio, episode, ep).then(value => {
      // Signed MegaPlay URLs are short lived. Never put them in the catalog.
      if (cache.size >= 256) cache.delete(cache.keys().next().value);
      cache.set(key, { value, until: start + 30000 });
      return value;
    }).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/(watch|stream|download)\/aniyan\/(\d+)\/(sub|dub)\/(?:aniyan-)?(\d+)\/?$/);
    if (!match) return json({ error: "Unknown AniYan route" }, 404);
    const [, action, id, audio, num] = match;
    const episode = Number(num);
    if (!Number.isSafeInteger(episode) || episode < 1) return json({ error: "Invalid episode" }, 400);
    try {
      const row = await catalog(id, { episode, audio });
      const ep = row.episodes[episode];
      if (!ep?.[audio]) return json({ error: "Episode or audio unavailable" }, 404);
      if (action === "download") return json(await downloads(row, audio, episode, ep));
      const refresh = url.searchParams.get("refresh") === "1";
      let data;
      try {
        data = await watch(row, audio, episode, ep, refresh);
      } catch (error) {
        if (error.status !== 502 || Date.now() - row.synced_at < 60000) throw error;
        const latest = await catalog(id, { force: true });
        const next = latest.episodes[episode];
        if (!next?.[audio] || (next.s_id === ep.s_id && next.chapter_id === ep.chapter_id)) throw error;
        data = await watch(latest, audio, episode, next, true);
      }
      if (action === "watch") return json(data);
      const location = await signProxyUrl(data.proxied_stream_url, env.PROXY_SECRET || process.env.PROXY_SECRET);
      return new Response(null, { status: 302, headers: { ...headers, Location: location } });
    } catch (err) {
      return json({ error: err.status ? err.message : /Timeout|Abort/.test(err.name) ? "AniYan timeout" : "AniYan request failed" }, err.status || 502);
    }
  }
};
