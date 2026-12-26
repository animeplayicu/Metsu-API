import { providerGet } from "../core/provider-request.js";
import { signProxyUrl, getWreqFetch, fetchViaWarp, fetchViaCfRelay } from "../proxy/_worker.js";

const SITE = "https://fli.cx";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": status === 200 ? "public, max-age=300" : "no-store",
    },
  });
}

function buildProxiedUrl(targetUrl) {
  return `/proxy?url=${encodeURIComponent(targetUrl)}&ref=${encodeURIComponent(`${SITE}/`)}&ext=.m3u8`;
}

async function fetchFlicxSources(anilistId, ep, audio) {
  const dubParam = audio === "dub" ? "&dub=1" : "";
  const apiUrl = `${SITE}/api/sources/anime/${anilistId}?e=${ep}${dubParam}`;
  const reqHeaders = {
    "User-Agent": UA,
    Referer: `${SITE}/watch/anime/${anilistId}/${ep}`,
    Origin: SITE,
  };
  const signal = AbortSignal.timeout(9000);
  let res = await providerGet(apiUrl, { headers: reqHeaders, signal });

  if (res.status === 403 || res.status >= 500) {
    const wreq = await getWreqFetch().catch(() => null);
    if (wreq) {
      try {
        const wRes = await wreq(apiUrl, { method: "GET", headers: reqHeaders, redirect: "follow", signal });
        if (wRes.ok) res = wRes;
      } catch {}
    }
    if (!res.ok) {
      try {
        const warpRes = await fetchViaWarp(apiUrl, { method: "GET", headers: reqHeaders, signal });
        if (warpRes && warpRes.ok) res = warpRes;
      } catch {}
    }
    if (!res.ok) {
      try {
        const rRes = await fetchViaCfRelay(apiUrl, "GET", reqHeaders.Referer, UA, undefined, undefined, signal);
        if (rRes && rRes.ok) res = rRes;
      } catch {}
    }
  }

  signal.throwIfAborted();
  if (!res.ok) {
    return { error: `fli.cx returned HTTP ${res.status}`, status: 502 };
  }

  const data = await res.json().catch(() => null);
  signal.throwIfAborted();
  if (!data) return { error: "Invalid JSON from fli.cx", status: 502 };
  if (!Array.isArray(data.sources)) return { error: "Invalid source schema from fli.cx", status: 502 };
  const candidates = data.sources.filter(s => s?.kind === "hls");
  const sources = candidates.filter(s => {
    if (typeof s.src !== "string") return false;
    try { return ["https:", "http:"].includes(new URL(s.src).protocol); }
    catch { return false; }
  });
  if (candidates.length && !sources.length) return { error: "Invalid source URL from fli.cx", status: 502 };
  const hlsSource =
    sources.find((s) => s?.kind === "hls" && s?.src && /beta/i.test(String(s.name || ""))) ||
    sources.find((s) => s?.kind === "hls" && s?.src);

  if (!hlsSource?.src) {
    return { error: `No HLS source found on fli.cx for ${anilistId} ep ${ep} (${audio})`, status: 404 };
  }

  return {
    hlsUrl: hlsSource.src,
    sourceName: hlsSource.name || "Beta",
    lang: hlsSource.lang || audio,
  };
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const path = url.pathname;

    // GET /watch/flicx/:id/:audio/(?:flicx-)?(:ep)
    let m = path.match(/^\/watch\/flicx\/(\d+)\/(sub|dub)\/(?:flicx-)?(\d+)\/?$/);
    if (m) {
      const anilistId = Number(m[1]);
      const audio = m[2];
      const ep = Number(m[3]);

      try {
        const result = await fetchFlicxSources(anilistId, ep, audio);
        if (result.error) {
          return json({ error: result.error }, result.status);
        }

        const proxied = buildProxiedUrl(result.hlsUrl);
        return json({
          provider: "flicx",
          anilistId,
          episode: ep,
          providerEpisode: ep,
          audio,
          source: result.sourceName,
          referer: `${SITE}/`,
          stream_url: result.hlsUrl,
          proxied_stream_url: proxied,
          streams: [
            {
              url: result.hlsUrl,
              proxied_url: proxied,
              type: "hls",
              quality: "1080p",
              isActive: true,
            },
          ],
        });
      } catch (err) {
        return json({ error: /Timeout|Abort/.test(err.name) ? "fli.cx timeout" : "fli.cx fetch failed" }, 502);
      }
    }

    // GET /stream/flicx/:id/:audio/:ep
    m = path.match(/^\/stream\/flicx\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      const anilistId = Number(m[1]);
      const audio = m[2];
      const ep = Number(m[3]);

      try {
        const result = await fetchFlicxSources(anilistId, ep, audio);
        if (result.error) {
          return json({ error: result.error }, result.status);
        }
        const location = await signProxyUrl(buildProxiedUrl(result.hlsUrl), env.PROXY_SECRET || globalThis.process?.env?.PROXY_SECRET);
        return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
      } catch (err) {
        return json({ error: /Timeout|Abort/.test(err.name) ? "fli.cx timeout" : "fli.cx stream failed" }, 502);
      }
    }

    return json({ error: "Not found" }, 404);
  },
};
