import { isUpstreamError } from "../proxy/_worker.js";

const origin = "http://localhost:3000";
const failures = new Map();

// Keep a short cooldown per segment. A missing episode must not disable a whole CDN.
export function createStreamCheck(buildPath, proxy, signal) {
  const pending = new Map();
  async function probe(stream, signal) {
    let path = await buildPath(stream);
    let expectPlaylist = true;
    for (let depth = 0; depth < 3; depth++) {
      if (signal?.aborted) return false;
      const url = new URL(path, origin);
      if (url.pathname !== "/proxy" || url.origin !== origin) return false;
      const target = new URL(url.searchParams.get("url"));
      // Refreshed signed query strings can point to newly available media.
      const key = target.href;
      if (failures.get(key) > Date.now()) return false;
      const response = await proxy(new Request(url, { signal, headers: { Origin: origin } }));
      const type = response.headers.get("content-type") || "";
      if (!response.ok || /json|html/i.test(type)) {
        if (signal && !signal.aborted) {
          const source = isUpstreamError(response) ? "upstream" : response.ok ? "invalid-content" : "proxy";
          console.warn("[reanime] proxy", target.host, "depth", depth, "HTTP", response.status, "source", source);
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
      path = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith("#"));
      if (!path) return false;
    }
    return false;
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
      pending.set(stream.url, Promise.race([probe(stream, probeSignal), timeout])
        .catch(() => false).finally(() => clearTimeout(timer)));
    }
    return pending.get(stream.url);
  };
}
