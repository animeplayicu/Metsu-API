const origin = "https://flixcloud.cc";

function normalize(link, audio, name) {
  try {
    const u = new URL(link);
    if (u.origin !== origin || !/^\/e\/[\w-]+\/?$/.test(u.pathname)) return null;
    if (audio === "dub") u.searchParams.set("a", "1");
    else u.searchParams.delete("a");
    return { dataLink: u.href, dataType: audio, serverName: name || "HD-" + (u.searchParams.get("v") || 1) };
  } catch { return null; }
}

function candidates(source, body, id, ep, audio) {
  if (source === "flixcloud") {
    if (body?.status !== "success" || !Array.isArray(body.data)) return [];
    return body.data.filter(row => Number(row.anilist_id) === Number(id) &&
      Number(row.episode) === ep && ["dual", audio].includes(String(row.audio).toLowerCase()))
      .map(row => normalize(row.player_url, audio)).filter(Boolean);
  }
  if (!body?.success || !Array.isArray(body.servers)) return [];
  return body.servers.filter(s => [audio, "s-" + audio].includes(s.dataType))
    .map(s => normalize(s.dataLink, audio, s.serverName)).filter(Boolean);
}

// Only the first provider that returns a validated HLS stream wins.
export async function selectHls(id, ep, audio, extract, request = fetch) {
  if (!/^\d+$/.test(String(id)) || !Number.isSafeInteger(ep) || ep < 1) {
    throw Object.assign(Error("Invalid anime or episode"), { status: 400 });
  }
  const raw = new URL("/videos/raw", origin);
  raw.search = new URLSearchParams({ anilist_id: id, episode: ep });
  const fallback = "/api/flix/" + id + "/" + ep;
  const stages = [
    ["flixcloud", [raw.href]],
    ["reanime", ["https://reanime.bz" + fallback, "https://reanime.cz" + fallback]]
  ];
  const failures = [];
  const attempted = new Set();
  for (const [source, urls] of stages) {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      let servers = [];
      for (const url of urls) {
        try {
          const res = await request(url, { headers: { Accept: "application/json" },
            signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
          if (!res.ok) {
            await res.body?.cancel();
            failures.push(source + " catalog HTTP " + res.status);
            continue;
          }
          servers = candidates(source, await res.json(), id, ep, audio)
            .filter(server => !attempted.has(server.dataLink));
          if (servers.length) break;
          failures.push(source + " no matching server");
        } catch {
          failures.push(source + " catalog unavailable");
        }
      }
      if (!servers.length || signal.aborted) continue;
      const unique = [...new Map(servers.map(s => [s.dataLink, s])).values()];
      const attempts = unique.map(async server => {
        attempted.add(server.dataLink);
        const stream = await extract(server, signal);
        if (!stream?.url) throw Error("No HLS URL");
        return { stream, server };
      });
      const deadline = new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(Error("timeout")), { once: true });
      });
      const winner = await Promise.race([Promise.any(attempts), deadline]);
      return { source, ...winner };
    } catch (err) {
      const stage = err instanceof AggregateError ? "no validated HLS" : "timeout";
      failures.push(source + " " + stage);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  throw Object.assign(Error(failures.join("; ")), { status: 502 });
}
