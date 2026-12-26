// Bound opaque sessions too. Public expiry timestamps can only shorten this window.
export function watchLifetime(data, limit, now = Date.now()) {
  let ttl = Math.min(limit, 900_000);
  function inspect(value, depth = 0) {
    if (typeof value !== "string" || depth > 2) return;
    let url;
    try { url = new URL(value, "https://local.invalid"); } catch { return; }
    for (const [name, raw] of url.searchParams) {
      if (name === "url") inspect(raw, depth + 1);
      if (!/^(exp|expires|expiry|e)$/i.test(name) || !/^\d{10}(?:\d{3})?$/.test(raw)) continue;
      const expires = Number(raw) * (raw.length === 10 ? 1000 : 1);
      ttl = Math.min(ttl, expires - now - 30_000);
    }
  }
  inspect(data.stream_url);
  inspect(data.proxied_stream_url);
  for (const group of [data.sources, data.streams, data.subtitles, data.subs]) {
    if (!Array.isArray(group)) continue;
    for (const row of group) {
      inspect(row?.url ?? row?.src ?? row);
      inspect(row?.proxied_url);
    }
  }
  return Math.max(0, ttl);
}

export function watchEdgeSeconds(server, remaining) {
  return server === "ree" ? 0 : Math.max(0, Math.min(600, Math.floor(remaining / 1000)));
}
