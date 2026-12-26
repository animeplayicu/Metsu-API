import { limited, observeLimit } from "../core/playback-health.js";
import { providerGet, failureSummary } from "../core/provider-request.js";
import { extractMegaPlayDetails } from "../extractors/megaplay.js";
import { getWreqFetch, fetchViaWarp, fetchViaCfRelay, isTargetUrlSafe } from "../proxy/_worker.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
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

export async function fetchWithCfFallback(url, options = {}) {
  const headers = { "User-Agent": UA, ...options.headers };
  const signal = options.signal || AbortSignal.timeout(9000);
  const response = await providerGet(url, { ...options, headers, signal });
  const target = String(url);
  if (!/^https?:/i.test(target)) return response;
  const ct = (response.headers?.get?.("content-type") || "").toLowerCase();
  const isBlocked = response.status === 403 || response.status >= 500 || (response.ok && /html/i.test(ct) && /\.m3u8/i.test(target));
  if (!isBlocked) return response;

  const hdrObj = { ...headers };
  const wreqHdrs = { ...headers };
  delete wreqHdrs["User-Agent"];
  delete wreqHdrs["user-agent"];

  const wreq = await getWreqFetch().catch(() => null);
  if (wreq) {
    try {
      const wRes = await wreq(target, { method: options.method || "GET", headers: wreqHdrs, redirect: "follow", signal });
      const wCt = (wRes.headers?.get?.("content-type") || "").toLowerCase();
      if (wRes.ok && !/html/i.test(wCt)) return wRes;
    } catch {}
  }

  try {
    const warpRes = await fetchViaWarp(target, { method: options.method || "GET", headers: wreqHdrs, signal });
    const warpCt = (warpRes?.headers?.get?.("content-type") || "").toLowerCase();
    if (warpRes && warpRes.ok && !/html/i.test(warpCt)) return warpRes;
  } catch {}

  try {
    const rRes = await fetchViaCfRelay(target, options.method || "GET", hdrObj.Referer || hdrObj.referer || "", UA, undefined, undefined, signal);
    const rCt = (rRes?.headers?.get?.("content-type") || "").toLowerCase();
    if (rRes && rRes.ok && !/html/i.test(rCt)) return rRes;
  } catch {}

  signal.throwIfAborted();
  return response;
}

const segmentChecks = new Map();
const failedSegments = new Map();

export function expiredMedia(url) {
  if (!url || !URL.canParse(url)) return false;
  for (const [key, value] of new URL(url).searchParams) {
    if (!/^(exp|expires|expiry)$/i.test(key) || !/^(\d{10}|\d{13})$/.test(value)) continue;
    if (Number(value) * (value.length === 10 ? 1000 : 1) <= Date.now() + 5000) return true;
  }
  return false;
}

function assertFresh(url) {
  if (expiredMedia(url)) throw Object.assign(Error("Expired HLS URL"), {code:"HLS_EXPIRED"});
}

async function checkSegment(url, referer, signal) {
  signal.throwIfAborted();
  assertFresh(url);
  // Include the entire query so a newly signed URL is immediately eligible.
  const key = JSON.stringify([url, referer]);
  const failed = failedSegments.get(key);
  if (failed?.until > Date.now()) throw Error("Segment HTTP " + failed.status);
  failedSegments.delete(key);
  let job = segmentChecks.get(key);
  if (!job) {
    const controller = new AbortController();
    job = { controller, users: 0 };
    job.work = readSegment(url, referer, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]))
      .catch(error => {
        const status = error.message?.match(/^Segment HTTP (403|404|410)$/)?.[1];
        if (status && !controller.signal.aborted)
          remember(failedSegments, key, {status, until: Date.now() + 20000});
        throw error;
      }).finally(() => {
        if (segmentChecks.get(key) === job) segmentChecks.delete(key);
      });
    if (segmentChecks.size < 256) segmentChecks.set(key, job);
  }
  job.users++;
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, {once:true});
  });
  try { await Promise.race([job.work, aborted]); }
  finally {
    signal.removeEventListener("abort", cancel);
    if (--job.users === 0) {
      if (segmentChecks.get(key) === job) segmentChecks.delete(key);
      job.controller.abort();
    }
  }
}

async function readSegment(url, referer, signal) {
  if (!isTargetUrlSafe(url)) throw Error("Invalid HLS segment");
  const host = new URL(url).host;
  if (limited(host)) throw Error("HLS HTTP 429");
  const res = await fetchWithCfFallback(url, { signal, redirect: "error",
    headers: { Referer: referer, "User-Agent": UA, Range: "bytes=0-1023" } });
  observeLimit(host, res);
  const reader = res.body?.getReader();
  try {
    if (![200, 206].includes(res.status)) throw Error("Segment HTTP " + res.status);
    const type = res.headers.get("content-type") || "";
    if (!reader || /html|json|mpegurl/i.test(type)) throw Error("Invalid HLS segment");
    const sample = new Uint8Array(188);
    let size = 0;
    while (size < sample.length) {
      const { done, value } = await reader.read();
      if (done) throw Error("Short HLS segment");
      const part = value.subarray(0, sample.length - size);
      sample.set(part, size);
      size += part.length;
    }
    if (/^(?:<!doctype|<html|\{\s*"|\[\s*\{|#EXTM3U)/i.test(new TextDecoder().decode(sample).trimStart()))
      throw Error("Invalid HLS segment");
  } catch (error) {
    console.warn("[hls-check] segment", host, res.status, failureSummary(error));
    throw error;
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

async function checkPlaylist(url, referer, signal, child = false) {
  assertFresh(url);
  if (!isTargetUrlSafe(url)) throw Error("Invalid HLS URL");
  const host = new URL(url).host;
  if (limited(host)) throw Error("HLS HTTP 429");
  const start = Date.now();
  const response = await fetchWithCfFallback(url, { headers: { Referer: referer }, signal });
  observeLimit(host, response);
  const type = response.headers.get("content-type") || "";
  const base = response.url || url;
  if (!response.ok || /html|json/i.test(type)) {
    await response.body?.cancel();
    const stage = child ? "media" : "entry";
    console.warn("[hls-check]", stage, new URL(base).hostname, response.status,
      type.split(";")[0].slice(0, 60), Date.now() - start, "ms");
    throw Error(response.ok ? "Invalid HLS content" : "HLS HTTP " + response.status);
  }
  const lines = (await response.text()).trim().split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw Error("Invalid HLS playlist");
  const variants = new Set();
  let segment = false;
  for (const [i, line] of lines.entries()) {
    if (line.startsWith("#EXTINF:")) segment = true;
    if (segment && !line.startsWith("#")) {
      await checkSegment(new URL(line, base).href, referer, signal);
      return url;
    }
    if (child || !line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const path = lines[i + 1];
    if (!path || path.startsWith("#") || !URL.canParse(path, base)) continue;
    const target = new URL(path, base).href;
    if (target !== base && isTargetUrlSafe(target)) variants.add(target);
  }
  let last;
  for (const target of [...variants].slice(0, 2)) {
    signal.throwIfAborted();
    try {
      await checkPlaylist(target, referer, signal, true);
      // Avoid sending the player back to a known broken first quality.
      if (last && lines.some(line => /^#EXT-X-MEDIA:.*TYPE=AUDIO/.test(line))) continue;
      return last ? target : url;
    }
    catch (error) { last = error; }
  }
  throw last || Error("Invalid HLS playlist");
}

const checksBySignal = new WeakMap();
export function validatePlaylist(url, referer, signal) {
  const timeout = AbortSignal.timeout(5000);
  if (!signal) return checkPlaylist(url, referer, timeout);
  if (!checksBySignal.has(signal)) checksBySignal.set(signal, new Map());
  const checks = checksBySignal.get(signal);
  const key = JSON.stringify([url, referer]);
  if (!checks.has(key)) {
    checks.set(key, checkPlaylist(url, referer, AbortSignal.any([timeout, signal]))
      .finally(() => checks.delete(key)));
  }
  return checks.get(key);
}

function onlyExpired(error) {
  return error instanceof AggregateError
    ? error.errors.length > 0 && error.errors.every(onlyExpired)
    : error.code === "HLS_EXPIRED";
}

export async function resolveFresh(run, signal) {
  try { return await run(); }
  catch (error) {
    if (!onlyExpired(error)) throw error;
    signal.throwIfAborted();
    return run();
  }
}

async function probe(link, signal) {
  return resolveFresh(() => probeOnce(link, signal), signal);
}

async function probeOnce(link, signal) {
  const details = await extractMegaPlayDetails(link, {
    cacheScripts: true,
    fetchImpl: (url, options) => fetchWithCfFallback(url, { ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]) })
  });
  const source = await Promise.any(details.sources.map(async item => {
    return { ...item, url: await validatePlaylist(item.url, ref, signal) };
  }));
  return { details, source };
}

// Resolve both identifiers concurrently. A slow MAL lookup cannot delay a working AniList stream.
export async function resolveHls({ id, mal, episode, audio, saved, refresh, scrape }, test = probe) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(14000)]);
  const reasons = new Set();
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
      reasons.add(failureSummary(error));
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
  try {
    const result = await scrape();
    if (result?.status !== 200 || !result.scraped?.streams?.some(s => s.type === "hls")) {
      console.warn("[bee] failed", id, episode, audio, [...reasons].join("; ") || "mapping", "site", result?.status);
    }
    return result;
  } catch (error) {
    console.warn("[bee] failed", id, episode, audio, [...reasons].join("; ") || "mapping", "site", failureSummary(error));
    throw error;
  }
}

export async function cachedHls(key, refresh, resolve) {
  const hit = results.get(key);
  if (!refresh && hit?.until > Date.now() && !expiredMedia(hit.data.stream_url)) return hit.data;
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
