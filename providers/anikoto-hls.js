import { extractMegaPlayDetails } from "../extractors/megaplay.js";

const ref = "https://megaplay.buzz/";
const misses = new Map();
const active = new Map();
const results = new Map();

function remember(map, key, value) {
  if (map.size >= 256) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function embedId(url, audio) {
  const match = String(url).match(/^https:\/\/megaplay\.buzz\/stream\/s-2\/(\d+)\/(sub|dub)(?:[?#]|$)/);
  return match?.[2] === audio ? Number(match[1]) : null;
}

export async function validatePlaylist(url, referer, signal) {
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(url, { headers: { Referer: referer },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
  if (!response.ok || /html|json/i.test(response.headers.get("content-type") || "")) {
    await response.body?.cancel();
    throw Error("HLS HTTP " + response.status);
  }
  const body = (await response.text()).trim();
  if (!body.startsWith("#EXTM3U") || !/^#EXT(?:INF:|-X-STREAM-INF:)/m.test(body) ||
      !body.split(/\r?\n/).some(line => line.trim() && !line.trim().startsWith("#"))) {
    throw Error("Invalid HLS playlist");
  }
}

async function probe(link, signal) {
  const details = await extractMegaPlayDetails(link, {
    cacheScripts: true,
    fetchImpl: (url, options) => fetch(url, { ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]) })
  });
  const source = await Promise.any(details.sources.map(async item => {
    await validatePlaylist(item.url, ref, signal);
    return item;
  }));
  return { details, source };
}

// Resolve both identifiers concurrently. A slow MAL lookup cannot delay a working AniList stream.
export async function resolveHls({ id, mal, episode, audio, saved, refresh, scrape }, test = probe) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(14000)]);
  async function attempt(kind, value, abort) {
    if (!Number.isSafeInteger(+value) || +value < 1 || abort.aborted) throw Error("Missing mapping");
    const path = kind + "/" + value + "/" + (kind === "s-2" ? "" : episode + "/") + audio;
    const link = ref + "stream/" + path;
    if (!refresh && misses.get(path) > Date.now()) throw Error("Recent mapping miss");
    try {
      const result = await test(link, abort);
      misses.delete(path);
      return { ...result, link, kind };
    } catch (error) {
      if (!abort.aborted && /HTTP (404|410)|file id not found|has no sources/i.test(error.message)) {
        remember(misses, path, Date.now() + 60000);
      }
      throw error;
    }
  }
  try {
    const lookup = typeof mal === "function" ? Promise.resolve().then(mal) : Promise.resolve(mal);
    const deadline = new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return await Promise.any([
      attempt("ani", id, signal),
      Promise.race([lookup, deadline]).then(value => attempt("mal", value, signal))
    ]);
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error;
  } finally {
    controller.abort();
  }
  if (saved) {
    try { return await attempt("s-2", saved, AbortSignal.timeout(14000)); }
    catch { /* Continue to the website if this episode ID no longer works. */ }
  }
  return scrape();
}

export async function cachedHls(key, refresh, resolve) {
  const hit = results.get(key);
  if (!refresh && hit?.until > Date.now()) return hit.data;
  if (!active.has(key)) {
    results.delete(key);
    const started = Date.now();
    const work = resolve().then(data => {
      if (data.stream_url && data.streams?.some(s => s.type === "hls")) {
        remember(results, key, { data, until: started + 30000 });
      }
      return data;
    }).finally(() => active.delete(key));
    active.set(key, work);
  }
  return active.get(key);
}
