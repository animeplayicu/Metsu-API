import { getWreqFetch, fetchViaCfRelay } from "../proxy/_worker.js";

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
  let res = await fetch(apiUrl, { headers: reqHeaders });

  if (res.status === 403 || res.status >= 500) {
    const wreq = await getWreqFetch().catch(() => null);
    if (wreq) {
      try {
        const wRes = await wreq(apiUrl, { method: "GET", headers: reqHeaders, redirect: "follow" });
        if (wRes.ok) res = wRes;
      } catch {}
    }
    if (!res.ok) {
      try {
        const rRes = await fetchViaCfRelay(apiUrl, "GET", reqHeaders.Referer, UA);
        if (rRes && rRes.ok) res = rRes;
      } catch {}
    }
  }

  if (!res.ok) {
    return { error: `fli.cx returned HTTP ${res.status}`, status: 502 };
  }

  const data = await res.json().catch(() => null);
  const sources = Array.isArray(data?.sources) ? data.sources : [];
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
  async fetch(request) {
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
        return json({ error: err.message || "fli.cx fetch failed" }, 502);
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
        return Response.redirect(buildProxiedUrl(result.hlsUrl), 302);
      } catch (err) {
        return json({ error: err.message || "fli.cx stream failed" }, 502);
      }
    }

    return json({ error: "Not found" }, 404);
  },
};
