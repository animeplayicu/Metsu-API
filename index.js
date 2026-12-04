import { getMedia }                from "./core/anilist.js";
import { mapAnimeIds }             from "./core/mapper.js";
import mkissaHandler               from "./providers/mkissa.js";
import reanimeHandler              from "./providers/reanime.js";
import anikotoHandler              from "./providers/anikoto.js";
import animeggHandler              from "./providers/animegg.js";
import animenosubHandler           from "./providers/animenosub.js";
import anizoneHandler              from "./providers/anizone.js";
import aniwavesHandler             from "./providers/aniwaves.js";
import senshiHandler               from "./providers/senshi.js";
import kaaHandler                  from "./providers/kickassanime.js";
import animedunyaHandler           from "./providers/animedunya.js";
import animeonsenHandler           from "./providers/animeonsen.js";
import anipmHandler                from "./providers/anipm.js";
import anipmbetaHandler            from "./providers/anipmbeta.js";
import anicloverHandler            from "./providers/aniclover.js";
import gotakuHandler               from "./providers/gotaku.js";
import strmcxHandler               from "./providers/strmcx.js";
import zokoHandler                 from "./providers/zoko.js";
import { getEpisodesResponse, getFilteredEpisodesResponse } from "./core/episode-cache.js";
import { resolveProviders }         from "./core/episode-strategy.js";
import { getAsync, setAsync, isFresh, mapTTL, WATCH_TTL, _CACHE_ENABLED } from "./core/smartcache.js";
import proxyHandler, { signProxyUrl } from "./proxy/_worker.js";
import { isDomainAllowed, validateRequestOrigin, getCorsHeaders } from "./core/auth-origins.js";
import { handleOgRoutes } from "./core/og-routes.js";

async function signProxyUrlsDeep(value, secret) {
  if (typeof value === "string") {
    if (value.startsWith("/proxy?") || /^https?:\/\/[^/]+\/proxy\?/i.test(value)) {
      return signProxyUrl(value, secret);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => signProxyUrlsDeep(item, secret)));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = await signProxyUrlsDeep(v, secret);
    }
    return out;
  }
  return value;
}

async function signJsonResponse(response, secret) {
  if (!secret || !response || response.status !== 200) return response;
  const ct = response.headers.get("content-type") || "";
  if (!ct.includes("application/json")) return response;
  try {
    const data = await response.clone().json();
    const signed = await signProxyUrlsDeep(data, secret);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(signed, null, 2), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return response;
  }
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
      ...extraHeaders,
    },
  });
}

function rewriteRequest(request, newPath) {
  const u = new URL(request.url);
  u.pathname = newPath;
  return new Request(u.toString(), { method: request.method, headers: request.headers });
}

const watchInflight = new Map();
const SIGNED_STREAM_WATCH_TTL = 15 * 60_000; // 15 minutes fresh cache

async function cachedWatch(cacheKey, handlerFn, ttl = WATCH_TTL) {
  const entry = await getAsync(cacheKey);
  if (entry && isFresh(entry)) return json(entry.data);

  if (watchInflight.has(cacheKey)) {
    await watchInflight.get(cacheKey).catch(() => {});
    const warm = await getAsync(cacheKey);
    if (warm && isFresh(warm)) return json(warm.data);
    return handlerFn();
  }

  const promise = (async () => {
    const response = await handlerFn();
    if (response.status === 200) {
      try {
        const data = await response.clone().json();
        if (data?.stream_url || (Array.isArray(data?.streams) && data.streams.length > 0)) {
          await setAsync(cacheKey, data, ttl);
        }
      } catch {}
    }
    return response;
  })();

  watchInflight.set(cacheKey, promise);
  try   { return await promise; }
  finally { watchInflight.delete(cacheKey); }
}

export default {
  async fetch(request, env) {
    const proxySecret = env?.PROXY_SECRET || (typeof process !== "undefined" ? process.env?.PROXY_SECRET : "") || "";
    const response = await handleApiFetch(request, env);
    const reqPath = new URL(request.url).pathname;
    if (proxySecret && reqPath !== "/proxy" && !reqPath.startsWith("/proxy/")) {
      return signJsonResponse(response, proxySecret);
    }
    return response;
  },
};

async function handleApiFetch(request, env) {
    const url  = new URL(request.url);
    const path = url.pathname;

    const corsHeaders = getCorsHeaders(request);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    // Whitelist Domain & Origin Protection
    if (!validateRequestOrigin(request)) {
      return new Response(JSON.stringify({ error: "Forbidden: Unauthorized domain" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "null",
        },
      });
    }

    // Health & Liveness probes
    if (path === "/ping") {
      return new Response("pong", { status: 200, headers: { "Content-Type": "text/plain", ...corsHeaders } });
    }
    if (path === "/health" || path === "/healthz" || path === "/livez" || path === "/readyz") {
      return json({ ok: true, status: "healthy" }, 200, { "Cache-Control": "no-store" });
    }

    // Block root landing page and docs
    if (path === "/" || path === "" || path === "/docs" || path === "/index.html") {
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: {
          "Content-Type": "application/json",
          ...corsHeaders,
        },
      });
    }

    if (path === "/proxy" || path.startsWith("/proxy/")) {
      return proxyHandler.fetch(request, env);
    }

    const ogResponse = await handleOgRoutes(request, env, path, url);
    if (ogResponse) return ogResponse;

    let m = path.match(/^\/map\/(\d+)\/?$/);
    if (m) {
      const anilistId = m[1];
      const cacheKey  = `map:${anilistId}`;
      const entry     = await getAsync(cacheKey);
      if (entry && isFresh(entry)) return json(entry.data);

      try {
        const [data, media] = await Promise.all([
          mapAnimeIds(anilistId),
          getMedia(anilistId).catch(() => null),
        ]);
        await setAsync(cacheKey, data, mapTTL(media?.status ?? "RELEASING"));
        return json(data);
      } catch (e) {
        if (entry) return json(entry.data);
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/episodes\/((?:[\w-]+\/)+)(\d+)\/?$/i);
    if (m) {
      const rawNames  = m[1].replace(/\/$/, "").split("/");
      const anilistId = m[2];
      const includeMap = url.searchParams.get("map") !== "false";
      const { resolved, unknown } = resolveProviders(rawNames);

      if (resolved.size === 0) {
        return json({ error: "No valid providers specified", unknown }, 400);
      }

      try {
        const data = await getFilteredEpisodesResponse(anilistId, resolved, includeMap);
        if (unknown.length) data._unknownProviders = unknown;
        return json(data);
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/episodes\/(\d+)\/?$/);
    if (m) {
      const anilistId = m[1];
      try {
        return json(await getEpisodesResponse(anilistId, env));
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/watch\/mkissa\/(\d+)\/(sub|dub)\/mkissa-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:mkissa:${id}:${audio}:${ep}`,
        () => mkissaHandler.fetch(request)
      );
    }

    if (path.match(/^\/captcha\/mkissa\/?$/)) {
      return mkissaHandler.fetch(request);
    }

    m = path.match(/^\/watch\/reanime\/(\d+)\/(sub|dub)\/reanime-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:reanime:${id}:${audio}:${ep}`,
        () => reanimeHandler.fetch(rewriteRequest(request, `/watch/${id}/${audio}/${ep}`), env),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/stream\/reanime\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return reanimeHandler.fetch(rewriteRequest(request, `/stream/${id}/${audio}/${ep}`), env);
    }

    m = path.match(/^\/stream\/anikoto\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      return anikotoHandler.fetch(request);
    }

    m = path.match(/^\/stream\/aniwaves\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      return aniwavesHandler.fetch(request);
    }

    m = path.match(/^\/stream\/animegg\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      return animeggHandler.fetch(request);
    }

    m = path.match(/^\/stream\/anipm\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      return anipmHandler.fetch(request);
    }

    m = path.match(/^\/watch\/anikoto\/(\d+)\/(sub|dub)\/anikoto-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anikoto:${id}:${audio}:${ep}`,
        () => anikotoHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/embed\/anikoto\/(\d+)\/(?:(sub|dub)\/)?(\d+)\/?$/);
    if (m) {
      return anikotoHandler.fetch(request);
    }

    m = path.match(/^\/download\/anikoto\/(\d+)\/(?:(sub|dub)\/)?(\d+)\/?$/);
    if (m) {
      return anikotoHandler.fetch(request);
    }

    m = path.match(/^\/watch\/animegg\/(\d+)\/(sub|dub)\/animegg-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animegg:${id}:${audio}:${ep}`,
        () => animeggHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/animenosub\/(\d+)\/(sub|dub)\/animenosub-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animenosub:${id}:${audio}:${ep}`,
        () => animenosubHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/anizone\/(\d+)\/(sub|dub)\/anizone-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anizone:${id}:${audio}:${ep}`,
        () => anizoneHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/aniwaves\/(\d+)\/(sub|dub|multi)\/aniwaves-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:aniwaves:${id}:${audio}:${ep}`,
        () => aniwavesHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/senshi\/(\d+)\/(sub|dub)\/senshi-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:senshi:${id}:${audio}:${ep}`,
        () => senshiHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/watch\/kaa\/(\d+)\/(sub|dub)\/kaa-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:kaa:${id}:${audio}:${ep}`,
        () => kaaHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/animedunya\/(\d+)\/(sub|dub)\/animedunya-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animedunya:${id}:${audio}:${ep}`,
        () => animedunyaHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/animeonsen\/(\d+)\/(sub|dub)\/animeonsen-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animeonsen:${id}:${audio}:${ep}`,
        () => animeonsenHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/anipm\/(\d+)\/(sub|dub)\/anipm-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anipm:${id}:${audio}:${ep}`,
        () => anipmHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/watch\/anipmbeta\/(\d+)\/(sub|dub|multi)\/(?:anipmbeta-)?(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anipmbeta:${id}:${audio}:${ep}`,
        () => anipmbetaHandler.fetch(request, env)
      );
    }

    m = path.match(/^\/stream\/anipmbeta\/(\d+)\/(sub|dub|multi)\/(\d+)\/?$/);
    if (m) {
      return anipmbetaHandler.fetch(request, env);
    }

    m = path.match(/^\/episodes\/anipmbeta\/(\d+)\/?$/);
    if (m) {
      return anipmbetaHandler.fetch(request, env);
    }

    m = path.match(/^\/watch\/aniclover\/(\d+)\/(sub|dub|multi)\/(?:aniclover-)?(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:aniclover:${id}:${audio}:${ep}`,
        () => anicloverHandler.fetch(request)
      );
    }

    m = path.match(/^\/stream\/aniclover\/(\d+)\/(sub|dub|multi)\/(\d+)\/?$/);
    if (m) {
      return anicloverHandler.fetch(request);
    }

    m = path.match(/^\/episodes\/aniclover\/(\d+)\/?$/);
    if (m) {
      return anicloverHandler.fetch(request);
    }

    m = path.match(/^\/watch\/gotaku\/([a-zA-Z0-9_-]+)\/(sub|dub)\/(?:gotaku-)?(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:gotaku:${id}:${audio}:${ep}`,
        () => gotakuHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/gotaku\/([a-zA-Z0-9_-]+)\/(\d+)\/?$/);
    if (m) {
      const [, id, ep] = m;
      return cachedWatch(
        `watch:gotaku:${id}:sub:${ep}`,
        () => gotakuHandler.fetch(request)
      );
    }

    m = path.match(/^\/embed\/gotaku\/([a-zA-Z0-9_-]+)\/(\d+)\/?$/);
    if (m) {
      return gotakuHandler.fetch(request);
    }

    m = path.match(/^\/episodes\/gotaku\/([a-zA-Z0-9_-]+)\/?$/);
    if (m) {
      return gotakuHandler.fetch(request);
    }

    m = path.match(/^\/watch\/strmcx\/(\d+)\/(sub|dub)\/(?:strmcx-)?(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:strmcx:${id}:${audio}:${ep}`,
        () => strmcxHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/strmcx\/(\d+)\/(\d+)\/?$/);
    if (m) {
      const [, id, ep] = m;
      return cachedWatch(
        `watch:strmcx:${id}:sub:${ep}`,
        () => strmcxHandler.fetch(request)
      );
    }

    m = path.match(/^\/episodes\/strmcx\/(\d+)\/?$/);
    if (m) {
      return strmcxHandler.fetch(request);
    }

    // Zoko (ZokoEmbed MAL-based, alias hianime) routes
    m = path.match(/^\/watch\/(?:zoko|hianime)\/(\d+)\/(sub|dub)\/(?:zoko-|hianime-)?(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:zoko:${id}:${audio}:${ep}`,
        () => zokoHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/(?:zoko|hianime)\/(\d+)\/(?:zoko-|hianime-)?(\d+)\/?$/);
    if (m) {
      const [, id, ep] = m;
      return cachedWatch(
        `watch:zoko:${id}:sub:${ep}`,
        () => zokoHandler.fetch(request)
      );
    }

    m = path.match(/^\/stream\/(?:zoko|hianime)\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      return zokoHandler.fetch(request);
    }

    m = path.match(/^\/stream\/(?:zoko|hianime)\/(\d+)\/(\d+)\/?$/);
    if (m) {
      return zokoHandler.fetch(request);
    }

    m = path.match(/^\/episodes\/(?:zoko|hianime)\/(\d+)\/?$/);
    if (m) {
      return zokoHandler.fetch(request);
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: {
        "Content-Type": "application/json",
        ...corsHeaders,
      },
    });
}
