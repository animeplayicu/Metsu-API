import { limited, observeLimit } from "../core/playback-health.js";
import { isUpstreamError } from "../proxy/_worker.js";
import { masterVariants } from "../proxy/hls-variants.js";

const origin = "http://localhost:3000";
const failures = new Map();

// Keep a short cooldown per segment. A missing episode must not disable a whole CDN.
export function createStreamCheck(buildPath, proxy, signal, onFallback, context = []) {
  const pending = new Map();
  async function probe(path, signal, depth = 0, expectPlaylist = true) {
    if (depth >= 3) return false;
    if (signal?.aborted) return false;
    const url = new URL(path, origin);
    if (url.pathname !== "/proxy" || url.origin !== origin) return false;
    const target = new URL(url.searchParams.get("url"));
    // Refreshed signed query strings can point to newly available media.
    const key = target.href;
    if (limited(target.host) || failures.get(key) > Date.now()) return false;
    const response = await proxy(new Request(url, { signal, headers: { Origin: origin } }));
    if (isUpstreamError(response)) observeLimit(target.host, response);
    const type = response.headers.get("content-type") || "";
    if (!response.ok || /json|html/i.test(type)) {
      if (signal && !signal.aborted) {
        const source = isUpstreamError(response) ? "upstream" : response.ok ? "invalid-content" : "proxy";
        console.warn("[reanime] proxy", target.host, "depth", depth, "HTTP", response.status, "source", source, ...context);
      }
      await response.body?.cancel();
      if (depth && [403, 404, 410].includes(response.status)) {
        if (failures.size >= 256) failures.delete(failures.keys().next().value);
        failures.set(key, Date.now() + 30000);
      }
      return false;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const prefix = new TextDecoder().decode(bytes.subarray(0, 64)).trimStart();
    if (!prefix.startsWith("#EXTM3U")) {
      // Encrypted chunks may carry image MIME types.
      return !expectPlaylist && !/mpegurl/i.test(type) && bytes.length >= 188 &&
        !/^(?:<!doctype|<html|\{\s*")/i.test(prefix);
    }
    const text = new TextDecoder().decode(bytes).trim();
    expectPlaylist = /^#EXT-X-STREAM-INF:/m.test(text);
    const aes = text.match(/^#EXT-X-KEY:.*METHOD=AES-128.*$/m);
    if (aes) {
      const uri = aes[0].match(/URI="([^"]+)"/)?.[1];
      if (!uri || signal?.aborted) return false;
      const keyUrl = new URL(uri, origin);
      if (keyUrl.origin !== origin || keyUrl.pathname !== "/proxy") return false;
      const keyResponse = await proxy(new Request(keyUrl, { signal, headers: { Origin: origin } }));
      if (!keyResponse.ok || /json|html/i.test(keyResponse.headers.get("content-type") || "")) {
        await keyResponse.body?.cancel();
        return false;
      }
      if ((await keyResponse.arrayBuffer()).byteLength !== 16) return false;
    }
    if (expectPlaylist) {
      if (depth !== 0) return false;
      const { variants } = masterVariants(text);
      const tried = new Set();
      for (const [index, variant] of variants.entries()) {
        if (signal.aborted) return false;
        if (tried.has(variant.path)) continue;
        tried.add(variant.path);
        // Reserve time for the next quality if an earlier request stalls.
        const attempt = index + 1 < variants.length
          ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : signal;
        let stop;
        try {
          const cancelled = new Promise(resolve => {
            stop = () => resolve(false);
            attempt.addEventListener("abort", stop, { once: true });
          });
          if (await Promise.race([probe(variant.path, attempt, depth + 1, true), cancelled])) {
            if (signal.aborted) return false;
            if (index > 0) onFallback?.(index, variant.quality);
            return true;
          }
        } catch {
          // A failed rendition must not discard the remaining qualities.
        } finally {
          attempt.removeEventListener("abort", stop);
        }
      }
      return false;
    }
    const first = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith("#"));
    return first ? probe(first, signal, depth + 1, false) : false;
  }

  return stream => {
    if (!stream?.url) return false;
    if (!pending.has(stream.url)) {
      let timer;
      const controller = new AbortController();
      const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(false); }, 15000);
      });
      const run = async () => probe(await buildPath(stream), probeSignal);
      pending.set(stream.url, Promise.race([run(), timeout])
        .catch(() => false).finally(() => clearTimeout(timer)));
    }
    return pending.get(stream.url);
  };
}
