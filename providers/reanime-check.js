const origin = "http://localhost:3000";
const failures = new Map();

// Keep a short cooldown per segment. A missing episode must not disable a whole CDN.
export function createStreamCheck(buildPath, proxy) {
  const pending = new Map();
  async function probe(stream) {
    let path = await buildPath(stream);
    for (let depth = 0; depth < 3; depth++) {
      const url = new URL(path, origin);
      if (url.pathname !== "/proxy" || url.origin !== origin) return false;
      const target = new URL(url.searchParams.get("url"));
      const key = target.host + target.pathname;
      if (failures.get(key) > Date.now()) return false;
      const response = await proxy(new Request(url, { headers: { Origin: origin } }));
      const type = response.headers.get("content-type") || "";
      if (!response.ok || /json|html/i.test(type)) {
        await response.body?.cancel();
        if (depth && [403, 404, 410].includes(response.status)) {
          if (failures.size >= 256) failures.delete(failures.keys().next().value);
          failures.set(key, Date.now() + 30000);
        }
        return false;
      }
      if (depth && !/mpegurl/i.test(type)) {
        // Encrypted chunks may carry image MIME types.
        const bytes = new Uint8Array(await response.arrayBuffer());
        const prefix = new TextDecoder().decode(bytes.subarray(0, 64));
        return bytes.length >= 188 && !/^\s*(?:<!doctype|<html|\{\s*")/i.test(prefix);
      }
      const text = (await response.text()).trim();
      if (!text.startsWith("#EXTM3U")) return false;
      path = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith("#"));
      if (!path) return false;
    }
    return false;
  }

  return stream => {
    if (!stream?.url) return false;
    if (!pending.has(stream.url)) {
      let timer;
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), 15000); });
      pending.set(stream.url, Promise.race([probe(stream), timeout])
        .catch(() => false).finally(() => clearTimeout(timer)));
    }
    return pending.get(stream.url);
  };
}
