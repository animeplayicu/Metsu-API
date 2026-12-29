import { masterVariants } from "./hls-variants.js";
import { decryptGotakuPlaylist, decryptGotakuSegmentPrefix } from "../core/gotaku-crypto.js";

/**
 * Cloudflare Pages & Workers Universal M3U8 / HLS Stream Proxy
 * Specially optimized for Reanime (Flixcloud XOR decryption), Anikoto (MegaPlay/MegaCloud),
 * and anime HLS stream providers.
 *
 * Unlimited Bandwidth on Cloudflare Pages / Workers.
 */

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const ALLOWED_DOMAINS = [
  "animetsu.site",
  "animetsu.me",
  "animetsu.de",
  "animetsu.us",
  "aniflix.uno",
  "aniflix.in",
  "aniflix.us",
  "localhost",
  "127.0.0.1",
];

function isOriginAllowed(originOrReferer) {
  if (!originOrReferer) return false;
  try {
    const host = new URL(originOrReferer).hostname.toLowerCase();
    return ALLOWED_DOMAINS.some((d) => host === d || host.endsWith("." + d));
  } catch {
    return false;
  }
}

function getProxySecret(env = {}) {
  return env?.PROXY_SECRET || (typeof process !== "undefined" ? process.env?.PROXY_SECRET : "") || "";
}

const _hmacKeyCache = new Map();
async function getHmacKey(secret) {
  if (_hmacKeyCache.has(secret)) return _hmacKeyCache.get(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
  _hmacKeyCache.set(secret, key);
  return key;
}

function toHex(buf) {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex) {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function hmacSignHex(secret, message) {
  const key = await getHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toHex(sig);
}

async function hmacVerifyHex(secret, message, sigHex) {
  const sigBytes = fromHex(sigHex);
  if (!sigBytes) return false;
  const key = await getHmacKey(secret);
  return crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(message));
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signProxyUrl(proxyUrlOrPath, secret) {
  if (!secret || typeof proxyUrlOrPath !== "string") return proxyUrlOrPath;
  const isRelative = proxyUrlOrPath.startsWith("/");
  const u = new URL(proxyUrlOrPath, "http://proxy.local");
  const target = u.searchParams.get("url") || u.searchParams.get("target") || u.searchParams.get("src");
  if (!target) return proxyUrlOrPath;
  const sig = await hmacSignHex(secret, target);
  u.searchParams.delete("exp");
  u.searchParams.set("sig", sig);
  return isRelative ? `${u.pathname}${u.search}` : u.toString();
}

function isPrivateOrBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::"
  ) {
    return true;
  }
  // IPv6 link-local (fe80::/10) & unique-local (fc00::/7)
  if (host.includes(":")) {
    if (/^(fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}|::ffff:)/i.test(host)) return true;
  }
  // IPv4 private / loopback / link-local / metadata ranges
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [, a, b] = ipv4.map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

export function isTargetUrlSafe(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (isPrivateOrBlockedHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function getDynamicCorsHeaders(request) {
  const origin = request?.headers?.get?.("origin") || request?.headers?.get?.("Origin");
  const referer = request?.headers?.get?.("referer") || request?.headers?.get?.("Referer");
  let allowOrigin = "https://animetsu.site";
  if (origin && isOriginAllowed(origin)) {
    allowOrigin = origin;
  } else if (referer && isOriginAllowed(referer)) {
    try {
      allowOrigin = new URL(referer).origin;
    } catch { }
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
    "Vary": "Origin",
  };
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "https://animetsu.site",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
  "Vary": "Origin",
};

const FLIX_SEGMENT_XOR_KEY = new Uint8Array([
  157, 42, 241, 71, 179, 142, 92, 112,
  166, 25, 228, 59, 216, 98, 15, 197
]);

let _wreqFetch = null;
export async function getWreqFetch() {
  if (_wreqFetch !== null) return _wreqFetch;
  if (typeof caches !== "undefined") {
    _wreqFetch = false;
    return false;
  }
  try {
    const wreqPath = ["..", "core", "wreq.js"].join("/");
    const mod = await import(wreqPath);
    _wreqFetch = mod.wreqFetch;
  } catch {
    _wreqFetch = false;
  }
  return _wreqFetch;
}

// In-memory cache for fast-path 302 redirects (e.g. AnimeGG -> vidcache storage origins)
const redirectCache = new Map();
// Short cooldown cache for hosts blocked by origin VPS IP (e.g. fernbucket / lostdreamland -> CF relay / WARP)
const relayCooldownCache = new Map();
const warpCooldownCache = new Map();

export function getOutboundProxyUrl(env) {
  const raw =
    env?.OUTBOUND_PROXY_URL ||
    (typeof process !== "undefined" ? process.env?.OUTBOUND_PROXY_URL : "") ||
    "";
  return String(raw).trim();
}

export async function fetchViaWarp(targetHref, options = {}, env = {}) {
  if (typeof caches !== "undefined") return null;
  const outboundProxy = getOutboundProxyUrl(env);
  if (!outboundProxy) return null;
  const wreq = await getWreqFetch().catch(() => null);
  if (!wreq) return null;
  const wreqHeaders = { ...(options.headers || {}) };
  delete wreqHeaders["User-Agent"];
  delete wreqHeaders["user-agent"];
  return wreq(targetHref, {
    method: options.method || "GET",
    headers: wreqHeaders,
    ...(options.body ? { body: options.body } : {}),
    redirect: "follow",
    signal: options.signal || AbortSignal.timeout(12000),
    session: "warp",
    proxy: outboundProxy,
  });
}

export async function fetchViaCfRelay(targetHref, method, referer, userAgent, range, env, signal) {
  const relayBase = (env?.CF_PROXY_RELAY || (typeof process !== "undefined" ? process.env?.CF_PROXY_RELAY : "") || "").trim();
  if (!relayBase) return null;
  const relayUrl = new URL(relayBase);
  if (relayUrl.pathname === "/") relayUrl.pathname = "/proxy";
  relayUrl.searchParams.set("url", targetHref);
  if (referer) relayUrl.searchParams.set("ref", referer);
  relayUrl.searchParams.set("raw", "1");
  const relayHeaders = {
    "User-Agent": userAgent,
    Accept: "*/*",
    Origin: "https://animetsu.site",
    Referer: "https://animetsu.site/",
  };
  const secret = getProxySecret(env);
  if (secret) relayHeaders["x-proxy-secret"] = secret;
  if (range) relayHeaders.Range = range;
  return fetch(relayUrl.toString(), {
    method,
    headers: relayHeaders,
    signal: signal || AbortSignal.timeout(12000),
    redirect: "follow",
  });
}

/**
 * Unwrap Flixcloud PNG/WebP disguised & XOR-encrypted MPEG-TS chunks
 */
function unwrapFlixSegment(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let offset = 0;
  let needsXor = false;

  const isWebp =
    bytes.length > 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;

  const isPng =
    bytes.length > 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a;

  if (isWebp) {
    offset = 12;
    needsXor = bytes[offset] !== 0x47;
  } else if (isPng) {
    offset = 8;
    needsXor = bytes[offset] !== 0x47;
  }

  if (!offset) return { data: bytes, isTs: false };

  const out = new Uint8Array(bytes.length - offset);
  out.set(bytes.subarray(offset));

  if (needsXor) {
    const keyLen = FLIX_SEGMENT_XOR_KEY.length;
    for (let i = 0; i < out.length; i++) {
      out[i] ^= FLIX_SEGMENT_XOR_KEY[i % keyLen];
    }
  }

  return { data: out, isTs: true };
}

/**
 * Decrypt FlixCloud Base64 + XOR manifest if encrypted
 */
function decryptFlixManifest(rawString, keyBase64) {
  const trimmed = rawString.trim();
  if (trimmed.startsWith("#EXTM3U")) return trimmed;
  if (!keyBase64) return trimmed;

  try {
    const keyBin = atob(keyBase64);
    const payloadBin = atob(trimmed);
    const keyBytes = new Uint8Array(keyBin.length);
    for (let i = 0; i < keyBin.length; i++) keyBytes[i] = keyBin.charCodeAt(i);

    const outBytes = new Uint8Array(payloadBin.length);
    for (let i = 0; i < payloadBin.length; i++) {
      outBytes[i] = payloadBin.charCodeAt(i) ^ keyBytes[i % keyBytes.length];
    }

    const decoded = new TextDecoder("utf-8").decode(outBytes).trim();
    if (decoded.startsWith("#EXTM3U")) {
      return decoded;
    }
  } catch (err) {
    // If decryption fails, return original
  }
  return trimmed;
}

/**
 * Auto-detect referer and origin based on target URL if not explicitly provided
 */
function detectDefaultHeaders(targetUrl) {
  const host = targetUrl.hostname.toLowerCase();

  // Flixcloud / Reanime / Atomic CDN / Fernbucket / Lostdreamland / CometCDN
  if (host.includes("flixcloud") || host.includes("reanime") || host.includes("atomic4cdn") || host.includes("rundowncdn") || host.includes("fernbucket") || host.includes("lostdreamland") || host.includes("cometcdn")) {
    return {
      referer: "https://flixcloud.cc/",
      origin: "https://flixcloud.cc",
    };
  }

  // CNO / Ani.pm beta / Beamcube
  if (host.includes("cno.to") || host.includes("beamcube")) {
    return {
      referer: "https://beta.cno.to/",
      origin: "",
      extraHeaders: host.includes("cno.to") ? { "x-anitv-peek": "1" } : undefined,
    };
  }

  // Fli.cx / s.fli.cx
  if (host === "fli.cx" || host.endsWith(".fli.cx")) {
    return {
      referer: "https://fli.cx/",
      origin: "https://fli.cx",
    };
  }

  // AniClover / Zanora
  if (host.includes("zanora") || host.includes("aniclover")) {
    return {
      referer: "https://aniclover.cc/",
      origin: "https://aniclover.cc",
    };
  }

  // Echovideo / Vidplay / VHS CDN / AniWaves
  if (host.includes("echovideo") || host.includes("vhscdn") || host.includes("vidplay")) {
    return {
      referer: "https://play.vhscdn.to/",
      origin: "https://play.vhscdn.to",
    };
  }

  // Anikoto / MegaPlay / HiAnime / RapidCloud
  if (host.includes("anikoto")) {
    return {
      referer: "https://anikototv.to/",
      origin: "https://anikototv.to",
    };
  }
  if (host.includes("megaplay") || host.includes("nexabloom")) {
    return {
      referer: "https://megaplay.buzz/",
      origin: "",
    };
  }
  if (host.includes("megacloud") || host.includes("rapid-cloud") || host.includes("hianimes")) {
    return {
      referer: "https://hianimes.re/",
      origin: "https://hianimes.re",
    };
  }

  // Animegg / Vidcache
  if (host.includes("animegg") || host.includes("vidcache")) {
    return {
      referer: "https://www.animegg.org/",
      origin: "https://www.animegg.org",
    };
  }

  // StrmCX / VelvetVault CDN
  if (host.includes("velvetvault") || host.includes("strm.cx")) {
    return {
      referer: "https://strm.cx/",
      origin: "https://strm.cx",
    };
  }

  // Aniwave / Vidstream / MegaF / EchoVideo
  if (host.includes("aniwave") || host.includes("aniwaves") || host.includes("vidstream") || host.includes("megaf") || host.includes("echovideo")) {
    return {
      referer: "https://play.echovideo.ru/",
      origin: "https://play.echovideo.ru",
    };
  }

  // AniZone / Vid-CDN
  if (host.includes("vid-cdn") || host.includes("anizone")) {
    return {
      referer: "https://anizone.to/",
      origin: "https://anizone.to",
    };
  }

  // Ani.pm / Settlar
  if (host.includes("settlar") || host.includes("anipm")) {
    return {
      referer: "https://embed.settlar.io/",
      origin: "https://embed.settlar.io",
    };
  }

  // AnimeGG / Vidcache CDN
  if (host.includes("animegg") || host.includes("vidcache.net")) {
    return {
      referer: "https://www.animegg.org/",
      origin: "https://www.animegg.org",
    };
  }

  // Gotaku / GotakuPlay
  if (host.includes("gotaku")) {
    return {
      referer: "https://gotakuplay.nl/",
      origin: "https://gotakuplay.nl",
    };
  }

  // Default fallback: use the target's own origin
  return {
    referer: `${targetUrl.origin}/`,
    origin: targetUrl.origin,
  };
}

async function buildProxiedUrl(proxyOrigin, targetUrlStr, context) {
  const u = new URL(proxyOrigin);
  u.pathname = context.pathname || "/";
  u.searchParams.set("url", targetUrlStr);

  if (context.referer) u.searchParams.set("ref", context.referer);
  if (context.origin) u.searchParams.set("origin", context.origin);
  if (context.key) u.searchParams.set("key", context.key);
  if (context.gtKey) u.searchParams.set("gt_key", context.gtKey);
  if (context.gtTok) u.searchParams.set("gt_tok", context.gtTok);
  if (context.gtBytes) u.searchParams.set("gt_bytes", String(context.gtBytes));
  if (context.ua && context.ua !== DEFAULT_UA) u.searchParams.set("ua", context.ua);
  if (context.customHeaders) u.searchParams.set("headers", context.customHeaders);

  if (context.secret) {
    return signProxyUrl(u.toString(), context.secret);
  }
  return u.toString();
}

/**
 * Rewrite M3U8 playlist content line-by-line
 */
async function rewriteM3U8(content, baseUrl, proxyOrigin, context) {
  const lines = content.split(/\r?\n/);
  const output = [];

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      output.push(line);
      continue;
    }

    if (trimmed.startsWith("#")) {
      // Rewrite DEFAULT/AUTOSELECT audio track when ?pref_audio=dub|sub is requested
      if (trimmed.startsWith("#EXT-X-MEDIA:TYPE=AUDIO") && context.prefAudio) {
        const isDub = context.prefAudio === "dub";
        const isEng = /LANGUAGE="?eng?"?/i.test(line) || /NAME="?[^"]*english/i.test(line);
        const isJpn = /LANGUAGE="?(ja|jpn)"?/i.test(line) || /NAME="?[^"]*(native|japanese)/i.test(line);
        if (isDub) {
          if (isEng) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=YES").replace(/AUTOSELECT=(NO|YES)/i, "AUTOSELECT=YES");
          else if (isJpn) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=NO");
        } else {
          if (isJpn) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=YES").replace(/AUTOSELECT=(NO|YES)/i, "AUTOSELECT=YES");
          else if (isEng) line = line.replace(/DEFAULT=(NO|YES)/i, "DEFAULT=NO");
        }
      }
      // Tags with URI="..." (e.g. #EXT-X-KEY, #EXT-X-MEDIA, #EXT-X-MAP, #EXT-X-PRELOAD-HINT)
      if (line.includes('URI="')) {
        const matches = [...line.matchAll(/URI="([^"]+)"/g)];
        let updated = line;
        for (const m of matches) {
          const uri = m[1];
          try {
            const absolute = new URL(uri, baseUrl).href;
            const proxied = await buildProxiedUrl(proxyOrigin, absolute, context);
            updated = updated.replace(`URI="${uri}"`, `URI="${proxied}"`);
          } catch { }
        }
        line = updated;
      }
      output.push(line);
    } else {
      // Segment or child playlist URL
      try {
        const absolute = new URL(trimmed, baseUrl).href;
        const proxied = await buildProxiedUrl(proxyOrigin, absolute, context);
        output.push(proxied);
      } catch {
        output.push(line);
      }
    }
  }

  return output.join("\n");
}

/**
 * Cloudflare Edge-Cached CNO.TO Library Handler (6-hour Global CDN Cache)
 * Zero VPS RAM: Cloudflare Edge serves single-anime metadata (~150 bytes) directly from CDN cache.
 */
async function handleCnoLibrary(request, reqUrl, env = {}, ctx = null) {
  const corsHeaders = getDynamicCorsHeaders(request);
  const rawId = reqUrl.searchParams.get("id") || reqUrl.searchParams.get("anilistId") || reqUrl.pathname.split("/").pop();
  const anilistId = Number(rawId);
  const cacheKey = new Request("https://beta.cno.to/library.json");
  const cache = typeof caches !== "undefined" ? caches.default : null;
  let cachedResponse = cache ? await cache.match(cacheKey) : null;

  if (!cachedResponse) {
    const upstream = await fetch("https://beta.cno.to/library.json", {
      headers: {
        "User-Agent": DEFAULT_UA,
        Referer: "https://beta.cno.to/",
        "x-anitv-peek": "1",
      },
      cf: {
        cacheTtl: 21600, // 6 hours on Cloudflare Global Edge CDN
        cacheEverything: true,
      },
    });

    if (!upstream.ok) {
      return new Response(JSON.stringify({ error: `Upstream cno.to library HTTP ${upstream.status}` }), {
        status: 502,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    const text = await upstream.text();
    const cacheHeaders = new Headers({
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=21600, s-maxage=21600",
      ...corsHeaders,
    });
    cachedResponse = new Response(text, { status: 200, headers: cacheHeaders });

    if (cache) {
      ctx?.waitUntil?.(cache.put(cacheKey, cachedResponse.clone())) || await cache.put(cacheKey, cachedResponse.clone()).catch(() => { });
    }
  }

  // If specific ID requested, return ONLY that anime's metadata (~150 bytes, zero VPS RAM!)
  if (Number.isFinite(anilistId) && anilistId > 0) {
    const data = await cachedResponse.json();
    const item = data.titles?.find((t) => t.id === anilistId);
    if (!item) {
      return new Response(JSON.stringify({ error: "Anime not found in cno library" }), {
        status: 404,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }
    return new Response(JSON.stringify(item.lib), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=21600, s-maxage=21600",
        "CF-Cache-Status": "HIT",
        ...corsHeaders,
      },
    });
  }

  // If entire library requested, return full JSON with 6-hour CDN cache
  return new Response(cachedResponse.body, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=21600, s-maxage=21600",
      ...corsHeaders,
    },
  });
}

/**
 * Main Request Handler
 */
// Internal attribution only. Never expose diagnostics or signed URLs in response headers.
// Cache only complete responses and stop before explicit URL expiry.
export function mediaCachePolicy(seconds, response, urls, now = Date.now(), browser = seconds, allowSignedSegment = false, diagnostic = {}) {
  const reject = reason => { diagnostic.reason = reason; return "no-store"; };
  const h = response.headers;
  const age = Number(h.get("age") || 0);
  if (response.status !== 200 || h.has("content-range")) return reject("partial");
  if (h.has("set-cookie")) return reject("set-cookie");
  if (!Number.isSafeInteger(age) || age < 0) return reject("invalid-age");
  if ((h.get("vary") || "").split(",").some(v => !/^(origin|accept-encoding)?$/i.test(v.trim())))
    return reject("vary");

  const controls = ["cache-control","cdn-cache-control","cloudflare-cdn-cache-control"]
    .map(k => h.get(k) || "");
  const directives = controls.join(",");
  for (const restriction of ["no-store", "private", "no-cache"]) {
    if (directives.split(",").some(v => v.trim().split("=")[0].trim().toLowerCase() === restriction))
      return reject("upstream-restricted-" + restriction);
  }
  const parsed = urls.filter(Boolean).map(value => new URL(value));
  const publicMedia = /(?:^|,)\s*public\s*(?:,|$)/i.test(controls[0]);
  // Only promote content-addressed public files with an explicit upstream lifetime.
  if (seconds === 604800 && allowSignedSegment && publicMedia &&
      /(?:^|,)\s*immutable\s*(?:,|$)/i.test(controls[0]) &&
      /\b(?:s-maxage|max-age)\s*=/i.test(controls[0]) &&
      parsed.length && parsed.every(u => u.pathname === "/proxy" ||
        (!u.search && /[./_-][a-f0-9]{16,64}\.(ts|m4s)$/i.test(u.pathname))) &&
      parsed.some(u => u.pathname !== "/proxy")) seconds = 31536000;

  // Shared caches use s-maxage in preference to max-age within each policy.
  for (const [i, control] of controls.entries()) {
    let shared = Infinity, client = Infinity;
    for (const part of control.split(",")) {
      if (!/^\s*(s-maxage|max-age)\b/i.test(part)) continue;
      const match = /^\s*(s-maxage|max-age)\s*=\s*(\d+|"\d+")\s*$/i.exec(part);
      if (!match) return reject("invalid-ttl");
      const ttl = Number(match[2].replaceAll('"',"")) - age;
      if (match[1].toLowerCase() === "s-maxage") shared = Math.min(shared,ttl);
      else client = Math.min(client,ttl);
    }
    if (i === 0) {
      if (client === Infinity && h.has("expires")) {
        const expires = Math.floor((Date.parse(h.get("expires")) - now)/1000);
        client = Number.isFinite(expires) ? expires : 0;
      }
      browser = Math.max(0, Math.min(browser,client));
    }
    seconds = Math.min(seconds, shared === Infinity ? client : shared);
  }
  if (!(seconds > 0)) return reject(age ? "upstream-expired-aged" : "upstream-expired");
  for (const url of parsed) {
    if (/\.(?:key|bin)$/i.test(url.pathname) || url.username || url.password) return reject("sensitive");
    let signed = false, expires = false;
    for (const [name,raw] of url.searchParams) {
      if (/^(?:token|sig|signature|auth|key|jwt|policy|hdnts|x-amz-.+|x-goog-.+)$/i.test(name)) signed = true;
      if (!/^(exp|expires|expiry)$/i.test(name)) continue;
      if (!/^\d{10}(?:\d{3})?$/.test(raw)) return reject("invalid-expiry");
      const end = Number(raw) * (raw.length > 10 ? 1 : 1000);
      seconds = Math.min(seconds, Math.floor((end-now)/1000)-5);
      expires = true;
    }
    if (signed) {
      if (!allowSignedSegment || !expires || !publicMedia) return reject("signed");
      seconds = Math.min(seconds,900);
      browser = Math.min(browser,300);
    }
  }
  if (seconds <= 0) return reject("url-expired");
  diagnostic.reason = "eligible";
  return "public, max-age=" + Math.min(browser, seconds) + ", s-maxage=" + seconds;
}

// Internal only. Never put upstream URLs, credentials or diagnostics on the wire.
const diagnostics = new WeakMap();
export const proxyDiagnostic = response => diagnostics.get(response);

const upstreamErrors = new WeakSet();
export function isUpstreamError(response) {
  return upstreamErrors.has(response);
}

// A file extension, MIME type or a single sync byte cannot establish TS framing.
function tsPrefix(bytes) {
  return bytes.length >= 564 && bytes[0] === 0x47 && bytes[188] === 0x47 && bytes[376] === 0x47;
}

function fragmentPrefix(bytes) {
  if (bytes.length < 12) return false;
  const size = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  const type = String.fromCharCode(...bytes.subarray(4, 8));
  return size >= 12 && size <= bytes.length && ["styp","moof","ftyp","sidx"].includes(type);
}

async function handleRequest(request, env = {}, ctx = null, diagnostic = {}) {
  const corsHeaders = getDynamicCorsHeaders(request);
  const proxySecret = getProxySecret(env);

  const reqOrigin = request.headers.get("origin") || request.headers.get("Origin");
  const reqReferer = request.headers.get("referer") || request.headers.get("Referer");

  // Handle CORS preflight
  if (request.method === "OPTIONS") {
    if (reqOrigin && !isOriginAllowed(reqOrigin)) {
      return new Response(JSON.stringify({ error: "Forbidden: Unauthorized domain" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "null",
        },
      });
    }
    return new Response(null, {
      status: 204,
      headers: corsHeaders,
    });
  }

  // Optional internal server-to-server secret header
  const internalSecret = request.headers.get("x-proxy-secret") || "";
  const hasValidInternalSecret = Boolean(proxySecret && internalSecret && timingSafeEqualStr(internalSecret, proxySecret));

  if (!hasValidInternalSecret) {
    // Block direct browser address-bar navigation / document loads
    const fetchMode = (request.headers.get("sec-fetch-mode") || "").toLowerCase();
    const fetchDest = (request.headers.get("sec-fetch-dest") || "").toLowerCase();
    if (fetchMode === "navigate" || fetchDest === "document") {
      return new Response(JSON.stringify({ error: "Forbidden: Direct browser access is not allowed" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "null",
        },
      });
    }

    // Strict Origin and Referer check (reject when both are missing or either is unauthorized)
    if ((!reqOrigin && !reqReferer) || (reqOrigin && !isOriginAllowed(reqOrigin)) || (reqReferer && !isOriginAllowed(reqReferer))) {
      return new Response(JSON.stringify({ error: "Forbidden: Unauthorized domain" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "null",
        },
      });
    }
  }

  const reqUrl = new URL(request.url);

  // Cloudflare Global CDN endpoint for cno.to Library (6-hour Edge Cache)
  if (reqUrl.pathname.includes("/cno-library") || reqUrl.searchParams.has("cno_library")) {
    return handleCnoLibrary(request, reqUrl, env, ctx);
  }

  const forwardedProto = request.headers.get("x-forwarded-proto");
  const isLocal = reqUrl.hostname === "localhost" || reqUrl.hostname.startsWith("127.");
  const proto = forwardedProto || (isLocal ? (reqUrl.protocol ? reqUrl.protocol.replace(":", "") : "http") : "https");
  const proxyOrigin = `${proto}://${reqUrl.host}`;

  // Extract query parameters
  let target = reqUrl.searchParams.get("url") || reqUrl.searchParams.get("target") || reqUrl.searchParams.get("src");

  // Support /proxy?https://... or /proxy? https://... (without url= parameter)
  if (!target && reqUrl.search) {
    const rawQuery = reqUrl.search.replace(/^\?/, "").trim();
    if (/^https?:\/\//i.test(rawQuery)) {
      target = rawQuery;
    } else {
      try {
        const decoded = decodeURIComponent(rawQuery).trim();
        if (/^https?:\/\//i.test(decoded)) target = decoded;
      } catch { }
    }
  }

  // Support /proxy/https://... (path-based)
  if (!target && reqUrl.pathname.startsWith("/proxy/http")) {
    target = reqUrl.pathname.replace(/^\/proxy\//, "") + (reqUrl.search || "");
  }

  const keyParam = reqUrl.searchParams.get("key") || reqUrl.searchParams.get("playlist_key") || "";
  const refererParam = reqUrl.searchParams.get("ref") || reqUrl.searchParams.get("referer") || "";

  // Disable built-in Player UI by default in production
  if (!target) {
    if (env?.ENABLE_PLAYER_UI === "true") {
      return servePlayerUI(proxyOrigin);
    }
    return new Response(JSON.stringify({ error: "Forbidden: Direct access is not allowed" }), {
      status: 403,
      headers: {
        "Content-Type": "application/json",
        ...corsHeaders,
      },
    });
  }

  if (reqUrl.searchParams.get("player") === "true" || reqUrl.searchParams.get("ui") === "true") {
    if (env?.ENABLE_PLAYER_UI === "true") {
      return servePlayerUI(proxyOrigin, target, keyParam, refererParam);
    }
    return new Response(JSON.stringify({ error: "Forbidden: Player UI disabled" }), {
      status: 403,
      headers: {
        "Content-Type": "application/json",
        ...corsHeaders,
      },
    });
  }

  // Verify static HMAC-SHA256 signature when PROXY_SECRET is configured (cache-friendly)
  if (proxySecret && !hasValidInternalSecret) {
    const sigParam = reqUrl.searchParams.get("sig");
    if (!sigParam) {
      return new Response(JSON.stringify({ error: "Forbidden: Missing signature" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          ...corsHeaders,
        },
      });
    }
    const validSig = await hmacVerifyHex(proxySecret, target, sigParam);
    if (!validSig) {
      return new Response(JSON.stringify({ error: "Forbidden: Invalid signature" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          ...corsHeaders,
        },
      });
    }
  }

  // Auto-unwrap nested or double-proxied URLs
  while (target && (target.startsWith("/proxy?") || target.startsWith("proxy?") || target.includes("/proxy?url=") || target.includes("proxy?url="))) {
    try {
      const parsedNested = new URL(target, "http://localhost");
      const inner = parsedNested.searchParams.get("url") || parsedNested.searchParams.get("target") || parsedNested.searchParams.get("src");
      if (inner && inner !== target) {
        target = inner;
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  // Base64 decode URL if needed (handles b64: or encoded query)
  if (target.startsWith("b64:")) {
    try {
      target = atob(target.slice(4));
    } catch { }
  }

  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    return new Response(
      JSON.stringify({ error: "Invalid target URL: " + target }),
      {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      }
    );
  }

  // SSRF protection: allow only public http/https URLs
  if (!isTargetUrlSafe(targetUrl.href)) {
    return new Response(JSON.stringify({ error: "Forbidden: Target URL not allowed" }), {
      status: 403,
      headers: {
        "Content-Type": "application/json",
        ...corsHeaders,
      },
    });
  }

  const hostname = targetUrl.hostname;
  diagnostic.provider = /(^|\.)(settlar\.io|anipm\.pk)$/.test(hostname) ? "pam"
    : /(^|\.)(flixcloud\.cc|fernbucket\.cc|lostdreamland\.cc|cometcdn\.top|polarcdn\.top|ignitecdn\.top)$/.test(hostname) ? "flix"
    : /(^|\.)(megaplay\.buzz|nexabloom\.top)$/.test(hostname) ? "mega" : "other";
  const publicGet = request.method === "GET" && !proxySecret &&
    !["authorization","x-proxy-secret"].some(k => request.headers.has(k)) &&
    !["sig","token","raw"].some(k => reqUrl.searchParams.has(k));
  function policy(edge, browser, allowSignedSegment = false) {
    return publicGet ? mediaCachePolicy(edge, upstreamResponse,
      [reqUrl, targetUrl, finalBaseUrl], Date.now(), browser, allowSignedSegment, diagnostic) : "no-store";
  }
  if (!publicGet) diagnostic.reason = "request-restricted";
  const isFlixCatalog = (targetUrl.hostname === "flixcloud.cc" && targetUrl.pathname === "/videos/raw") ||
    (["reanime.cz", "reanime.bz"].includes(targetUrl.hostname) && targetUrl.pathname.startsWith("/api/flix/"));
  const cache = publicGet && !isFlixCatalog && typeof caches !== "undefined" ? caches.default : null;
  let cacheKey = null;
  if (cache && request.method === "GET") {
    cacheKey = new Request(request.url);
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      const respHeaders = new Headers(cachedResponse.headers);
      respHeaders.set("CF-Cache-Status", "HIT");
      respHeaders.set("Access-Control-Allow-Origin", corsHeaders["Access-Control-Allow-Origin"]);
      respHeaders.set("Vary", "Origin");
      return new Response(cachedResponse.body, {
        status: cachedResponse.status,
        statusText: cachedResponse.statusText,
        headers: respHeaders,
      });
    }
  }

  // Auto-detect or parse referer & origin
  const detected = detectDefaultHeaders(targetUrl);
  const referer =
    reqUrl.searchParams.get("ref") ||
    reqUrl.searchParams.get("referer") ||
    detected.referer;
  const origin = reqUrl.searchParams.get("origin") || detected.origin;
  const userAgent = reqUrl.searchParams.get("ua") || DEFAULT_UA;
  const customHeadersParam = reqUrl.searchParams.get("headers");
  const prefAudioParam = (reqUrl.searchParams.get("pref_audio") || "").toLowerCase();
  const prefAudio = prefAudioParam === "sub" || prefAudioParam === "dub" ? prefAudioParam : "";
  const gtKey = reqUrl.searchParams.get("gt_key") || "";
  const gtTok = reqUrl.searchParams.get("gt_tok") || "";
  const gtBytes = Number(reqUrl.searchParams.get("gt_bytes")) || 0;

  const context = {
    pathname: reqUrl.pathname,
    referer,
    origin,
    key: keyParam,
    gtKey,
    gtTok,
    gtBytes,
    ua: userAgent,
    customHeaders: customHeadersParam,
    prefAudio,
    secret: proxySecret,
  };

  // Build upstream request headers
  const upstreamHeaders = new Headers();
  upstreamHeaders.set("User-Agent", userAgent);
  if (referer) upstreamHeaders.set("Referer", referer);
  if (origin) upstreamHeaders.set("Origin", origin);
  upstreamHeaders.set("Accept", "*/*");
  upstreamHeaders.set("Accept-Language", "en-US,en;q=0.9");

  // Forward Range header if present (crucial for video chunking/seeking)
  const range = request.headers.get("Range");
  if (range) {
    upstreamHeaders.set("Range", range);
  }

  // Apply auto-detected extra headers (e.g. x-anitv-peek for cno.to)
  if (detected.extraHeaders) {
    for (const [k, v] of Object.entries(detected.extraHeaders)) {
      upstreamHeaders.set(k, v);
    }
  }

  // Parse additional custom headers from JSON if provided
  if (customHeadersParam) {
    try {
      const extra = JSON.parse(customHeadersParam);
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v === "string") upstreamHeaders.set(k, v);
      }
    } catch { }
  }

  const hostLow = targetUrl.hostname.toLowerCase();
  const isCfHost = hostLow.includes("settlar") ||
    hostLow.includes("anipm") ||
    hostLow.includes("fernbucket") ||
    hostLow.includes("lostdreamland");
  const isBlockedFlixCdn =
    hostLow.includes("fernbucket") ||
    hostLow.includes("lostdreamland") ||
    hostLow.includes("cometcdn") ||
    hostLow.includes("polarcdn") ||
    hostLow.includes("ignitecdn") ||
    hostLow.includes("nexabloom") ||
    hostLow.includes("megaplay") ||
    hostLow === "fli.cx" ||
    hostLow.endsWith(".fli.cx");

  // Fast-path for cached 302 redirects (e.g. AnimeGG -> vidcache storage origins)
  const fastPathTarget = redirectCache.get(targetUrl.href);
  let activeFetchUrl = fastPathTarget || targetUrl.href;

  let upstreamResponse;
  let relayResponse;
  const wreq = await getWreqFetch();

  // If this CDN host recently blocked direct VPS IP, go directly via WARP / CF relay first
  const warpCooldownUntil = warpCooldownCache.get(hostLow) || 0;
  if (
    typeof caches === "undefined" &&
    warpCooldownUntil > Date.now() &&
    getOutboundProxyUrl(env)
  ) {
    try {
      const warpRes = await fetchViaWarp(
        activeFetchUrl,
        { method: request.method, signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]), headers: Object.fromEntries(upstreamHeaders.entries()) },
        env
      );
      if (warpRes) {
        const warpCt = (warpRes.headers.get("content-type") || "").toLowerCase();
        if (warpRes.ok && !warpCt.includes("application/json") && !warpCt.includes("text/html")) {
          upstreamResponse = warpRes;
        }
      }
    } catch {}
  }

  const cooldownUntil = isBlockedFlixCdn ? (relayCooldownCache.get(hostLow) || 0) : 0;
  if (
    !upstreamResponse &&
    typeof caches === "undefined" &&
    cooldownUntil > Date.now() &&
    !hostLow.includes("workers.dev")
  ) {
    try {
      const relayRes = await fetchViaCfRelay(activeFetchUrl, request.method, referer, userAgent, range, env, AbortSignal.any([request.signal, AbortSignal.timeout(12000)]));
      if (relayRes) {
        const relayCt = (relayRes.headers.get("content-type") || "").toLowerCase();
        if (relayRes.ok && !relayCt.includes("application/json") && !relayCt.includes("text/html")) {
          upstreamResponse = relayResponse = relayRes;
        }
      }
    } catch { }
  }

  if (!upstreamResponse && isCfHost && wreq) {
    try {
      const headersObj = Object.fromEntries(upstreamHeaders.entries());
      upstreamResponse = await wreq(activeFetchUrl, {
        method: request.method, signal: request.signal, headers: headersObj,
        redirect: "follow",
      });
    } catch { }
  }

  if (!upstreamResponse) {
    try {
      upstreamResponse = await fetch(activeFetchUrl, {
        method: request.method, signal: request.signal, headers: upstreamHeaders,
        redirect: "follow",
      });
    } catch (err) {
      if (wreq) {
        try {
          const headersObj = Object.fromEntries(upstreamHeaders.entries());
          upstreamResponse = await wreq(activeFetchUrl, {
            method: request.method, signal: request.signal, headers: headersObj,
            redirect: "follow",
          });
        } catch (wreqErr) {
          return new Response(
            JSON.stringify({
              error: "Upstream fetch failed",
              details: wreqErr.message,
              target: activeFetchUrl,
            }),
            {
              status: 502,
              headers: { "Content-Type": "application/json", ...corsHeaders },
            }
          );
        }
      } else {
        return new Response(
          JSON.stringify({
            error: "Upstream fetch failed",
            details: err.message,
            target: activeFetchUrl,
          }),
          {
            status: 502,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          }
        );
      }
    }
  }

  // If fast-path target failed or expired (e.g. 403, 404, 410), invalidate cache and re-fetch original target
  if (fastPathTarget && (upstreamResponse.status === 403 || upstreamResponse.status === 404 || upstreamResponse.status === 410)) {
    redirectCache.delete(targetUrl.href);
    activeFetchUrl = targetUrl.href;
    try {
      upstreamResponse = await fetch(activeFetchUrl, {
        method: request.method, signal: request.signal, headers: upstreamHeaders,
        redirect: "follow",
      });
    } catch { }
  }

  // Cache resolved 302 redirect destination to bypass origin latency on subsequent requests
  if (upstreamResponse && upstreamResponse !== relayResponse && upstreamResponse.url && upstreamResponse.url !== targetUrl.href && upstreamResponse.status < 400) {
    redirectCache.set(targetUrl.href, upstreamResponse.url);
    if (redirectCache.size > 2000) {
      redirectCache.delete(redirectCache.keys().next().value);
    }
  }

  let rawContentType = (upstreamResponse.headers.get("content-type") || "").toLowerCase();

  // If upstream returned 403/502/503 or HTML challenge when expecting media, retry via wreq (direct), then WARP proxy
  if (
    wreq &&
    !isCfHost &&
    (upstreamResponse.status === 403 || (upstreamResponse.status === 200 && rawContentType.includes("text/html")))
  ) {
    try {
      const headersObj = Object.fromEntries(upstreamHeaders.entries());
      delete headersObj["user-agent"];
      delete headersObj["User-Agent"];
      const retryRes = await wreq(targetUrl.href, {
        method: request.method, signal: request.signal, headers: headersObj,
        redirect: "follow",
      });
      const retryContentType = (retryRes.headers.get("content-type") || "").toLowerCase();
      if (retryRes.status === 200 && !retryContentType.includes("text/html")) {
        upstreamResponse = retryRes;
        rawContentType = retryContentType;
      }
    } catch { }
  }

  // Fallback via OUTBOUND_PROXY_URL (Cloudflare WARP) when VPS IP is blocked/rate-limited
  if (
    typeof caches === "undefined" &&
    getOutboundProxyUrl(env) &&
    (
      [403, 502, 503].includes(upstreamResponse.status) ||
      (isBlockedFlixCdn && upstreamResponse.status === 404) ||
      (upstreamResponse.status === 200 && rawContentType.includes("text/html"))
    )
  ) {
    try {
      const warpRes = await fetchViaWarp(
        activeFetchUrl,
        { method: request.method, signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]), headers: Object.fromEntries(upstreamHeaders.entries()) },
        env
      );
      if (warpRes) {
        const warpCt = (warpRes.headers.get("content-type") || "").toLowerCase();
        if (warpRes.ok && !warpCt.includes("application/json") && !warpCt.includes("text/html")) {
          upstreamResponse = warpRes;
          rawContentType = warpCt;
          warpCooldownCache.set(hostLow, Date.now() + 300_000);
          if (warpCooldownCache.size > 100) {
            warpCooldownCache.delete(warpCooldownCache.keys().next().value);
          }
        }
      }
    } catch {}
  }

  // Fallback via Cloudflare Worker relay when VPS IP is blocked by fernbucket/lostdreamland/cometcdn (returns 404/403 JSON)
  if (
    typeof caches === "undefined" &&
    isBlockedFlixCdn &&
    !upstreamResponse.ok &&
    !hostLow.includes("workers.dev")
  ) {
    try {
      const relayRes = await fetchViaCfRelay(activeFetchUrl, request.method, referer, userAgent, range, env, AbortSignal.any([request.signal, AbortSignal.timeout(12000)]));
      if (relayRes) {
        const relayCt = (relayRes.headers.get("content-type") || "").toLowerCase();
        if (relayRes.ok && !relayCt.includes("application/json") && !relayCt.includes("text/html")) {
          upstreamResponse = relayResponse = relayRes;
          rawContentType = relayCt;
          relayCooldownCache.set(hostLow, Date.now() + 300_000);
          if (relayCooldownCache.size > 100) {
            relayCooldownCache.delete(relayCooldownCache.keys().next().value);
          }
        }
      }
    } catch { }
  }

  if (isFlixCatalog) {
    const headers = new Headers(corsHeaders);
    headers.set("Content-Type", upstreamResponse.headers.get("content-type") || "application/json");
    headers.set("Cache-Control", "no-store");
    const retry = upstreamResponse.headers.get("retry-after");
    if (retry) headers.set("Retry-After", retry);
    return new Response(upstreamResponse.body, { status: upstreamResponse.status, headers });
  }

  // Never cache or wrap upstream 4xx/5xx error responses as 200 immutable segments
  if (!upstreamResponse.ok && upstreamResponse.status !== 206) {
    const errBody = await upstreamResponse.arrayBuffer().catch(() => new ArrayBuffer(0));
    const failure = new Response(errBody, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: {
        ...corsHeaders,
        "Content-Type": rawContentType || "application/json",
        "Cache-Control": "no-store",
      },
    });
    failure.headers.set("CDN-Cache-Control", "no-store");
    failure.headers.set("Cloudflare-CDN-Cache-Control", "no-store");
    const retryAfter = upstreamResponse.headers.get("retry-after");
    if (retryAfter) failure.headers.set("Retry-After", retryAfter);
    upstreamErrors.add(failure);
    return failure;
  }

  // Raw passthrough mode when acting as a CF Edge relay for a VPS origin
  if (reqUrl.searchParams.get("raw") === "1") {
    const rawHeaders = new Headers(corsHeaders);
    if (rawContentType) rawHeaders.set("Content-Type", upstreamResponse.headers.get("content-type"));
    rawHeaders.set("Cache-Control", "no-store");
    for (const h of ["content-length", "content-range", "accept-ranges"]) {
      const val = upstreamResponse.headers.get(h);
      if (val) rawHeaders.set(h, val);
    }
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: rawHeaders,
    });
  }

  // Final URL after any redirects
  // The relay endpoint is transport metadata, not the location of the media playlist.
  const finalBaseUrl = upstreamResponse === relayResponse ? activeFetchUrl : (upstreamResponse.url || activeFetchUrl);

  // For MP4 files (e.g. Animegg / Vidcache): stream directly with Range & 206 Partial Content support
  const isMp4 =
    targetUrl.pathname.endsWith(".mp4") ||
    rawContentType.includes("video/mp4") ||
    finalBaseUrl.includes(".mp4");

  if (isMp4) {
    diagnostic.reason = "mp4";
    const responseHeaders = new Headers(corsHeaders);
    responseHeaders.set("Content-Type", "video/mp4");
    responseHeaders.set("Accept-Ranges", "bytes");

    const contentLen = upstreamResponse.headers.get("content-length");
    if (contentLen) responseHeaders.set("Content-Length", contentLen);

    const contentRange = upstreamResponse.headers.get("content-range");
    if (contentRange) responseHeaders.set("Content-Range", contentRange);

    // Do NOT force Cloudflare edge caching on MP4 streams:
    // edge caching locks a single Origin's CORS header and breaks HTTP 206 Range requests.
    responseHeaders.set("Cache-Control", "no-store, no-cache, must-revalidate");
    responseHeaders.set("CDN-Cache-Control", "no-store");
    responseHeaders.set("Cloudflare-CDN-Cache-Control", "no-store");
    responseHeaders.set("Vary", "Origin, Range");

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  }

  // A byte range is not a complete object. Preserve offsets and never cache as HTTP 200.
  if (upstreamResponse.status === 206 && range && upstreamResponse.headers.has("content-range")) {
    diagnostic.reason = "partial";
    const headers = new Headers(corsHeaders);
    for (const field of ["content-range", "accept-ranges", "content-type"]) {
      const value = upstreamResponse.headers.get(field);
      if (value) headers.set(field, value);
    }
    headers.set("Cache-Control", "no-store");
    headers.set("CDN-Cache-Control", "no-store");
    return new Response(upstreamResponse.body, { status: 206, headers });
  }

  // Stream ordinary MPEG-TS without buffering the complete file. Keep the
  // existing decoder for transformed payloads, even if mislabeled as TS.
  if (!cache && request.method === "GET" && !range && !gtKey && !keyParam &&
      upstreamResponse.status === 200 && upstreamResponse.body &&
      !upstreamResponse.headers.has("content-encoding") &&
      /^video\/mp2t(?:;|$)/i.test(rawContentType) && /\.ts$/i.test(targetUrl.pathname) &&
      reqUrl.searchParams.get("vtt") !== "1" && !upstreamResponse.headers.has("content-range")) {
    const reader = upstreamResponse.body.getReader();
    const first = await reader.read();
    const stream = new ReadableStream({
      start(c) {
        if (first.done) c.close();
        else c.enqueue(first.value);
      },
      async pull(c) {
        const next = await reader.read();
        if (next.done) c.close();
        else c.enqueue(next.value);
      },
      cancel(reason) { return reader.cancel(reason); }
    }, { highWaterMark: 0 });
    if (first.value?.[0] === 0x47) {
      const headers = new Headers(corsHeaders);
      headers.set("Content-Type", "video/mp2t");
      for (const name of ["Content-Length", "Accept-Ranges"]) {
        const value = upstreamResponse.headers.get(name);
        if (value) headers.set(name, value);
      }
      // Don't stall playback waiting for additional upstream chunks.
      const length = headers.get("Content-Length");
      const framed = tsPrefix(first.value) && (length === null ||
        (Number(length) >= first.value.length && Number(length) % 188 === 0));
      if (!framed) diagnostic.reason = first.value.length < 564 ? "short-prefix" : "invalid-ts";
      const tsPolicy = framed ? policy(604800, 86400, true) : "no-store";
      for (const name of ["Cache-Control", "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"])
        headers.set(name, tsPolicy);
      return new Response(stream, { headers });
    }
    upstreamResponse = new Response(stream, { headers: upstreamResponse.headers });
  }

  // Read raw payload for playlists and media segments
  const arrayBuf = await upstreamResponse.arrayBuffer();
  const rawBytes = new Uint8Array(arrayBuf);

  // Check if content is an M3U8 playlist directly from header bytes
  const isDirectExtM3U =
    rawBytes.length >= 7 &&
    rawBytes[0] === 0x23 && // '#'
    rawBytes[1] === 0x45 && // 'E'
    rawBytes[2] === 0x58 && // 'X'
    rawBytes[3] === 0x54 && // 'T'
    rawBytes[4] === 0x4d && // 'M'
    rawBytes[5] === 0x33 && // '3'
    rawBytes[6] === 0x55;   // 'U'

  const isGotakuPlaylist = Boolean(gtKey && gtTok && targetUrl.pathname.startsWith("/p/"));
  const isGotakuSegment = Boolean(gtKey && targetUrl.pathname.startsWith("/s/"));

  const isM3U8PlaylistUrl =
    isDirectExtM3U ||
    isGotakuPlaylist ||
    targetUrl.pathname.endsWith(".m3u8") ||
    targetUrl.search.includes(".m3u8") ||
    targetUrl.href.includes(".m3u8") ||
    rawContentType.includes("application/vnd.apple.mpegurl") ||
    rawContentType.includes("application/x-mpegurl") ||
    rawContentType.includes("audio/x-mpegurl");

  const isM3U8Url = isM3U8PlaylistUrl || targetUrl.pathname.endsWith(".key");

  // If this might be an M3U8 playlist or encryption key
  if (isM3U8Url) {
    const rawText = new TextDecoder("utf-8").decode(rawBytes);

    // Check if plain M3U8, Gotaku AES-GCM playlist, or encrypted FlixCloud manifest
    let decryptedText = rawText;
    if (isGotakuPlaylist) {
      try {
        decryptedText = (await decryptGotakuPlaylist(gtKey, gtTok, rawBytes)).trim();
      } catch { }
    } else {
      decryptedText = decryptFlixManifest(rawText, keyParam);
    }

    if (decryptedText.startsWith("#EXTM3U")) {
      const variant = reqUrl.searchParams.get("ree_variant");
      let playlist = decryptedText;
      if (variant !== null) {
        playlist = /^\d+$/.test(variant) && masterVariants(decryptedText).select(Number(variant));
        if (!playlist) return new Response("HLS variant unavailable", {
          status: 502, headers: { ...corsHeaders, "Cache-Control": "no-store" }
        });
      }
      const rewritten = await rewriteM3U8(playlist, finalBaseUrl, proxyOrigin, context);
      const isMaster = /^#EXT-X-STREAM-INF:/m.test(playlist) || targetUrl.pathname.endsWith("master.m3u8");
      // Flixcloud ?token= master manifests emit short-lived (120s) child playlist tokens;
      // never cache them at CDN/browser so players always receive fresh child playlist tokens,
      // while immutable segments and resolved inner playlists stay edge-cached.
      const hasShortLivedChildren = variant !== null ||
        isMaster &&
        targetUrl.hostname.toLowerCase().includes("flixcloud") &&
        targetUrl.searchParams.has("token") &&
        !keyParam;

      const unsafeChildren = /#EXT-X-(?:SESSION-)?KEY:|[?&](?:sig|token|key|exp|expires|expiry|signature|auth)=/i.test(playlist + "\n" + rewritten);
      const vod = /^#EXT-X-ENDLIST\s*$/m.test(playlist);
      diagnostic.reason = unsafeChildren || hasShortLivedChildren ? "protected-playlist" : "dynamic-playlist";
      const cacheControl = hasShortLivedChildren || unsafeChildren || isGotakuPlaylist || (!isMaster && !vod)
        ? "no-store, no-cache, must-revalidate"
        : policy(isMaster ? 300 : 3600, isMaster ? 30 : 60);
      const cdnCacheControl = cacheControl.startsWith("no-store") ? "no-store" : cacheControl;

      const playlistResponse = new Response(rewritten, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": cacheControl,
          "CDN-Cache-Control": cdnCacheControl,
          "Cloudflare-CDN-Cache-Control": cdnCacheControl,
        },
      });

      if (cdnCacheControl !== "no-store" && cache && cacheKey && request.method === "GET") {
        ctx?.waitUntil?.(cache.put(cacheKey, playlistResponse.clone()));
      }

      return playlistResponse;
    }

    // JSON response auto-rewriter (e.g. for AniClover api/watch JSON)
    if (rawContentType.includes("application/json") || rawContentType.includes("text/json")) {
      let jsonText = new TextDecoder("utf-8").decode(arrayBuf);
      try {
        const data = JSON.parse(jsonText);
        const rewriteUrl = async (u) => {
          if (typeof u === "string" && (u.includes("zanora.xyz") || u.includes("m3u8-proxy"))) {
            const raw = `${proxyOrigin}/proxy?url=${encodeURIComponent(u)}&ref=https%3A%2F%2Faniclover.cc%2F`;
            return proxySecret ? signProxyUrl(raw, proxySecret) : raw;
          }
          return u;
        };

        if (data.streamUrl) data.streamUrl = await rewriteUrl(data.streamUrl);
        if (Array.isArray(data.streams)) {
          for (const s of data.streams) {
            if (s.url) s.url = await rewriteUrl(s.url);
          }
        }
        if (Array.isArray(data.sources)) {
          for (const s of data.sources) {
            if (s.file) s.file = await rewriteUrl(s.file);
          }
        }
        if (Array.isArray(data.subtitles)) {
          for (const s of data.subtitles) {
            if (s.url) s.url = await rewriteUrl(s.url);
            if (s.file) s.file = await rewriteUrl(s.file);
          }
        }
        if (Array.isArray(data.tracks)) {
          for (const t of data.tracks) {
            if (t.file) t.file = await rewriteUrl(t.file);
          }
        }
        if (data.thumbnails) data.thumbnails = await rewriteUrl(data.thumbnails);
        jsonText = JSON.stringify(data, null, 2);
      } catch { }

      return new Response(jsonText, {
        status: upstreamResponse.status,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          // Rewritten playback JSON can contain short-lived signed child URLs.
          "Cache-Control": "no-store",
          "CDN-Cache-Control": "no-store",
          "Cloudflare-CDN-Cache-Control": "no-store",
        },
      });
    }

    // Never cache or pass raw encrypted/invalid .m3u8 responses (e.g. missing key or expired token ciphertext)
    if (isM3U8PlaylistUrl) {
      return new Response(
        JSON.stringify({
          error: "Encrypted or invalid M3U8 playlist returned by upstream",
          hint: keyParam ? "Decryption key did not produce #EXTM3U" : "Missing decryption key or expired token",
        }),
        {
          status: 502,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "CDN-Cache-Control": "no-store",
            "Cloudflare-CDN-Cache-Control": "no-store",
          },
        }
      );
    }

    return new Response(arrayBuf, {
      status: upstreamResponse.status,
      headers: {
        ...corsHeaders,
        "Content-Type": rawContentType || "application/octet-stream",
        "Cache-Control": "no-store",
        "CDN-Cache-Control": "no-store",
      },
    });
  }

  // Subtitle handler (.vtt / .srt / .ass / ?vtt=1) -> always serve WEBVTT (text/vtt; charset=utf-8)
  const pathLow = targetUrl.pathname.toLowerCase();
  let finalPathLow = "";
  try {
    finalPathLow = new URL(finalBaseUrl).pathname.toLowerCase();
  } catch { }
  const wantVtt = reqUrl.searchParams.get("vtt") === "1";
  const isMediaBinary =
    !wantVtt &&
    (/\.(ts|m4s|mp4|m4a|aac|mp3|png|webp|jpg|jpeg|bin|key)$/i.test(pathLow) ||
      /\.(ts|m4s|mp4|m4a|aac|mp3|png|webp|jpg|jpeg|bin|key)$/i.test(finalPathLow) ||
      rawContentType.startsWith("video/") ||
      rawContentType.startsWith("audio/") ||
      (rawBytes.length > 0 && rawBytes[0] === 0x47));
  const isVtt = !isMediaBinary && (pathLow.endsWith(".vtt") || finalPathLow.endsWith(".vtt") || rawContentType.includes("text/vtt"));
  const isSrt = !isMediaBinary && (pathLow.endsWith(".srt") || finalPathLow.endsWith(".srt") || rawContentType.includes("subrip"));
  const isAss = !isMediaBinary && (pathLow.endsWith(".ass") || pathLow.endsWith(".ssa") || finalPathLow.endsWith(".ass") || finalPathLow.endsWith(".ssa"));

  if (wantVtt || isVtt || isSrt || isAss) {
    const rawSub = new TextDecoder("utf-8").decode(rawBytes).replace(/^\uFEFF/, "");
    const trimmed = rawSub.trimStart();
    let vttText = rawSub;

    if (!trimmed.startsWith("WEBVTT")) {
      if (isAss || trimmed.includes("[Script Info]") || /^Dialogue:/m.test(rawSub)) {
        const lines = rawSub.replace(/\r\n/g, "\n").split("\n");
        let startIdx = 1, endIdx = 2, textIdx = 9, colCount = 10;
        const cues = [];
        const toVttTime = (t) => {
          const m = String(t || "").trim().match(/^(\d+):(\d{2}):(\d{2})[.:](\d{1,3})$/);
          if (!m) return null;
          const hh = m[1].padStart(2, "0");
          const ms = m[4].length === 2 ? `${m[4]}0` : m[4].padEnd(3, "0").slice(0, 3);
          return `${hh}:${m[2]}:${m[3]}.${ms}`;
        };
        for (const line of lines) {
          if (/^Format:/i.test(line)) {
            const cols = line.slice(7).split(",").map((c) => c.trim().toLowerCase());
            colCount = cols.length;
            if (cols.includes("start")) startIdx = cols.indexOf("start");
            if (cols.includes("end")) endIdx = cols.indexOf("end");
            if (cols.includes("text")) textIdx = cols.indexOf("text");
          } else if (/^Dialogue:/i.test(line)) {
            const rest = line.slice(9).trimStart();
            const parts = [];
            let pos = 0;
            for (let i = 0; i < colCount - 1; i++) {
              const comma = rest.indexOf(",", pos);
              if (comma === -1) break;
              parts.push(rest.slice(pos, comma).trim());
              pos = comma + 1;
            }
            parts.push(rest.slice(pos));
            const st = toVttTime(parts[startIdx]);
            const en = toVttTime(parts[endIdx]);
            const body = (parts[textIdx] || "")
              .replace(/\{[^}]*\}/g, "")
              .replace(/\\N|\\n/gi, "\n")
              .replace(/\\h/g, " ")
              .trim();
            if (st && en && body) cues.push({ st, en, body });
          }
        }
        cues.sort((a, b) => a.st.localeCompare(b.st));
        vttText = "WEBVTT\n\n" + cues.map((c) => `${c.st} --> ${c.en}\n${c.body}`).join("\n\n") + "\n";
      } else if (isSrt || rawSub.includes("-->")) {
        const normalized = rawSub
          .replace(/\r\n/g, "\n")
          .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
          .replace(/(\d{1,2}:\d{2}),(\d{3})/g, "$1.$2");
        vttText = `WEBVTT\n\n${normalized.trimStart()}`;
      }
    }

    const subtitleTTL = policy(2592000, 86400);
    return new Response(vttText, {
      status: upstreamResponse.status,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": subtitleTTL,
        "CDN-Cache-Control": subtitleTTL,
        "Cloudflare-CDN-Cache-Control": subtitleTTL,
      },
    });
  }

  // For media segments (.ts, .m4s, disguised .png / .webp / Gotaku AES-CTR chunks, etc.)
  let segmentBytes;
  let isTs;
  if (isGotakuSegment) {
    if (rawContentType.includes("text/html")) {
      return new Response(JSON.stringify({ error: "Upstream returned HTML instead of Gotaku segment" }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    segmentBytes = await decryptGotakuSegmentPrefix(gtKey, targetUrl.href, rawBytes, gtBytes || 8192);
    isTs = segmentBytes.length > 0 && segmentBytes[0] === 0x47;
  } else {
    ({ data: segmentBytes, isTs } = unwrapFlixSegment(arrayBuf));
  }

  const responseHeaders = new Headers(corsHeaders);
  // Generic binary MIME is common for TS. One leading G alone is insufficient.
  const verifiedTs = tsPrefix(segmentBytes) && segmentBytes.length % 188 === 0;
  if (isTs || verifiedTs || segmentBytes[0] === 0x47) {
    responseHeaders.set("Content-Type", "video/mp2t");
  } else if (rawContentType) {
    responseHeaders.set("Content-Type", rawContentType);
  } else {
    responseHeaders.set("Content-Type", "video/mp2t");
  }

  responseHeaders.set("Content-Length", String(segmentBytes.byteLength));
  responseHeaders.set("Accept-Ranges", "bytes");

  diagnostic.reason ||= "unrecognized-media";
  const isSegmentMedia = verifiedTs || fragmentPrefix(segmentBytes);
  if (!isSegmentMedia && !diagnostic.reason.startsWith("request-")) {
    diagnostic.reason = segmentBytes[0] === 0x47 ? "invalid-ts" : "unverified-media";
  }
  const edgeCacheSetting = segmentBytes.length && isSegmentMedia &&
    !/text\/html|application\/json|mpegurl/i.test(rawContentType)
    ? policy(604800, 86400, true) : "no-store";
  responseHeaders.set("Cache-Control", edgeCacheSetting);
  responseHeaders.set("CDN-Cache-Control", edgeCacheSetting);
  responseHeaders.set("Cloudflare-CDN-Cache-Control", edgeCacheSetting);

  // Response(Uint8Array) copies the entire segment. Hand off the owned bytes instead.
  const payload = new ReadableStream({
    start(controller) {
      controller.enqueue(segmentBytes);
      controller.close();
    }
  });
  const segmentResponse = new Response(payload, {
    status: 200,
    statusText: "OK",
    headers: responseHeaders,
  });

  if (edgeCacheSetting !== "no-store" && cache && cacheKey && request.method === "GET") {
    ctx?.waitUntil?.(cache.put(cacheKey, segmentResponse.clone()));
  }

  return segmentResponse;
}

/**
 * Built-in Web Video Player UI for testing
 */
function servePlayerUI(proxyOrigin, initialUrl = "", initialKey = "", initialRef = "") {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Metsu Stream Proxy | Cloudflare Pages</title>
  <script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #090d16;
      --card: #121927;
      --border: #1f2a3d;
      --primary: #6366f1;
      --primary-hover: #4f46e5;
      --accent: #06b6d4;
      --text: #f1f5f9;
      --text-muted: #94a3b8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Outfit', sans-serif;
      background: radial-gradient(circle at top, #131b2e 0%, var(--bg) 100%);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 2rem 1rem;
    }
    .container {
      width: 100%;
      max-width: 960px;
      display: flex;
      flex-direction: column;
      gap: 1.5rem;
    }
    .header {
      text-align: center;
    }
    .header h1 {
      font-size: 2.2rem;
      background: linear-gradient(135deg, #a5b4fc, #38bdf8);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      margin-bottom: 0.5rem;
    }
    .header p {
      color: var(--text-muted);
      font-size: 0.95rem;
    }
    .badge {
      display: inline-block;
      padding: 0.25rem 0.75rem;
      border-radius: 9999px;
      font-size: 0.75rem;
      background: rgba(99, 102, 241, 0.15);
      border: 1px solid rgba(99, 102, 241, 0.3);
      color: #a5b4fc;
      margin-bottom: 0.75rem;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 1.5rem;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.4);
    }
    .form-group {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      margin-bottom: 1rem;
    }
    label {
      font-size: 0.85rem;
      font-weight: 500;
      color: var(--text-muted);
    }
    input, select {
      background: #0c121e;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 0.75rem 1rem;
      color: var(--text);
      font-size: 0.95rem;
      outline: none;
      transition: all 0.2s;
    }
    input:focus, select:focus {
      border-color: var(--primary);
      box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.25);
    }
    .row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 1rem;
    }
    @media (max-width: 640px) {
      .row { grid-template-columns: 1fr; }
    }
    .btn {
      background: linear-gradient(135deg, var(--primary), var(--primary-hover));
      color: white;
      border: none;
      border-radius: 10px;
      padding: 0.85rem 1.5rem;
      font-size: 1rem;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      transition: transform 0.15s, box-shadow 0.15s;
    }
    .btn:hover {
      transform: translateY(-1px);
      box-shadow: 0 4px 14px rgba(99, 102, 241, 0.4);
    }
    .video-container {
      width: 100%;
      aspect-ratio: 16 / 9;
      background: #000;
      border-radius: 12px;
      overflow: hidden;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
    }
    video {
      width: 100%;
      height: 100%;
      object-fit: contain;
    }
    .url-output {
      margin-top: 1rem;
      background: #090d16;
      border: 1px solid var(--border);
      padding: 0.75rem;
      border-radius: 8px;
      font-family: monospace;
      font-size: 0.82rem;
      word-break: break-all;
      color: #38bdf8;
      cursor: pointer;
    }
    .status-badge {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.85rem;
      color: var(--text-muted);
      margin-top: 0.5rem;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10b981;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="badge">🚀 Cloudflare Pages / Worker Proxy</div>
      <h1>Metsu HLS Stream Proxy</h1>
      <p>High-speed, zero-bandwidth-drain proxy for Reanime, Anikoto, and HLS streams</p>
    </div>

    <div class="card" style="border-color: #6366f1; background: rgba(99, 102, 241, 0.05);">
      <h3 style="margin-bottom: 0.75rem; color: #a5b4fc; font-size: 1.1rem; display: flex; align-items: center; gap: 0.5rem;">
        ⚡ Quick Anime Player (Reanime / Anikoto)
      </h3>
      <div class="row">
        <div class="form-group">
          <label for="quickProvider">Provider</label>
          <select id="quickProvider">
            <option value="reanime">Reanime (Flixcloud Encrypted)</option>
            <option value="anikoto">Anikoto (Megaplay / HiAnime)</option>
            <option value="animegg">Animegg (Direct MP4)</option>
          </select>
        </div>
        <div class="form-group">
          <label for="quickAnilistId">AniList ID (e.g. 16498 for Attack on Titan)</label>
          <input type="text" id="quickAnilistId" value="16498" />
        </div>
      </div>
      <div class="row">
        <div class="form-group">
          <label for="quickAudio">Audio</label>
          <select id="quickAudio">
            <option value="sub">Sub (Japanese + English Sub)</option>
            <option value="dub">Dub (English)</option>
          </select>
        </div>
        <div class="form-group">
          <label for="quickEp">Episode</label>
          <input type="number" id="quickEp" value="1" min="1" />
        </div>
      </div>
      <button class="btn" style="background: linear-gradient(135deg, #06b6d4, #6366f1);" onclick="loadAndPlayQuickAnime()">
        ⚡ Fetch & Play Anime from Reanime/Anikoto
      </button>
      <div id="quickStatus" style="font-size: 0.85rem; color: #38bdf8; margin-top: 0.5rem; display: none;"></div>
    </div>

    <div class="card">
      <div class="video-container">
        <video id="player" controls playsinline></video>
      </div>
    </div>

    <div class="card">
      <h3 style="margin-bottom: 0.75rem; font-size: 1rem; color: var(--text-muted);">Custom M3U8 Stream Tester</h3>
      <div class="form-group">
        <label for="streamUrl">M3U8 Stream URL</label>
        <input type="text" id="streamUrl" placeholder="https://.../master.m3u8" />
      </div>

      <div class="row">
        <div class="form-group">
          <label for="key">FlixCloud Decryption Key (For Reanime)</label>
          <input type="text" id="key" placeholder="VxTj7nxvuWLVckZi6HU..." />
        </div>
        <div class="form-group">
          <label for="referer">Referer Header</label>
          <input type="text" id="referer" placeholder="https://reanime.to/ or https://flixcloud.cc/" />
        </div>
      </div>

      <button class="btn" onclick="playStream()">▶ Play Custom M3U8</button>

      <div id="outputBox" style="display: none;">
        <div class="status-badge"><span class="dot"></span> Proxied Stream URL (Click to copy):</div>
        <div class="url-output" id="proxiedUrlDisplay" onclick="copyUrl()"></div>
      </div>
    </div>
  </div>

  <script>
    const proxyBase = window.location.origin + window.location.pathname.replace(/\\/$/, "");
    let hls = null;

    async function loadAndPlayQuickAnime() {
      const provider = document.getElementById("quickProvider").value;
      const anilistId = document.getElementById("quickAnilistId").value.trim();
      const audio = document.getElementById("quickAudio").value;
      const ep = document.getElementById("quickEp").value.trim();
      const status = document.getElementById("quickStatus");

      if (!anilistId) return alert("Please enter an AniList ID");

      status.style.display = "block";
      status.textContent = "⏳ Fetching stream details from " + provider + "...";

      try {
        const apiUrl = window.location.origin + "/watch/" + provider + "/" + anilistId + "/" + audio + "/" + provider + "-" + ep;
        const res = await fetch(apiUrl);
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || ("API returned status " + res.status));
        }
        const data = await res.json();
        const streamUrl = data.stream_url || data.streams?.[0]?.url;
        if (!streamUrl) throw new Error("No stream URL found in API response");

        const key = data.key || data.playlist_key || data.streams?.[0]?.playlist_key || data.streams?.[0]?.key || "";
        const referer = ((provider === "reanime") ? "https://flixcloud.cc/" : (provider === "animegg" ? "https://www.animegg.org/" : (data.streams?.[0]?.referer || data.headers?.Referer || "https://hianimes.re/")));

        document.getElementById("streamUrl").value = streamUrl;
        document.getElementById("key").value = key;
        document.getElementById("referer").value = referer;

        status.textContent = "✅ Loaded: " + (data.anime || "Anime") + " Ep " + ep + " (" + (data.server || "Stream") + "). Starting playback...";

        playStream();
      } catch (err) {
        status.textContent = "❌ Failed: " + err.message;
      }
    }

    function playStream() {
      const rawUrl = document.getElementById("streamUrl").value.trim();
      const referer = document.getElementById("referer").value.trim();
      const key = document.getElementById("key").value.trim();
      if (!rawUrl) return alert("Please enter an M3U8 URL");

      let proxiedUrl;
      if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
        const u = new URL(proxyBase + (proxyBase.endsWith("/") ? "" : "/"));
        u.searchParams.set("url", rawUrl);
        if (referer) u.searchParams.set("ref", referer);
        if (key) u.searchParams.set("key", key);
        proxiedUrl = u.toString();
      } else if (rawUrl.startsWith("/proxy")) {
        proxiedUrl = window.location.origin + rawUrl;
      } else {
        proxiedUrl = rawUrl;
      }

      document.getElementById("proxiedUrlDisplay").textContent = proxiedUrl;
      document.getElementById("outputBox").style.display = "block";

      const video = document.getElementById("player");
      const isMp4 = rawUrl.includes(".mp4") || proxiedUrl.includes(".mp4");

      if (isMp4) {
        if (hls) {
          hls.destroy();
          hls = null;
        }
        video.src = proxiedUrl;
        video.muted = true;
        video.play().catch((err) => {
          console.log("Autoplay blocked, click play on video player:", err);
        });
      } else if (Hls.isSupported()) {
        if (hls) hls.destroy();
        hls = new Hls({
          enableWorker: true,
          lowLatencyMode: true,
        });
        hls.loadSource(proxiedUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          video.muted = true; // Chrome/Edge requires muted for instant autoplay
          video.play().catch((err) => {
            console.log("Autoplay blocked, click play on video player:", err);
          });
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
          console.error("HLS Error:", data);
        });
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = proxiedUrl;
        video.play().catch(() => {});
      }
    }

    function copyUrl() {
      const text = document.getElementById("proxiedUrlDisplay").textContent;
      navigator.clipboard.writeText(text).then(() => {
        alert("Copied to clipboard!");
      });
    }

    const initUrl = ${JSON.stringify(initialUrl)};
    const initKey = ${JSON.stringify(initialKey)};
    const initRef = ${JSON.stringify(initialRef)};

    window.addEventListener("DOMContentLoaded", () => {
      if (initUrl) {
        document.getElementById("streamUrl").value = initUrl;
        if (initKey) document.getElementById("key").value = initKey;
        if (initRef) document.getElementById("referer").value = initRef;
        setTimeout(playStream, 100);
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}

// Support both Cloudflare Workers & Cloudflare Pages Functions
export default {
  async fetch(request, env = {}, ctx = null) {
    const diagnostic = {};
    const response = await handleRequest(request, env, ctx, diagnostic);
    if (response.status >= 400) diagnostic.reason = "error";
    diagnostics.set(response, diagnostic);
    if (response.status >= 400) {
      for (const name of ["Cache-Control","CDN-Cache-Control","Cloudflare-CDN-Cache-Control"])
        response.headers.set(name, "no-store");
    }
    return response;
  },
};
