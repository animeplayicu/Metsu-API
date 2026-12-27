import { BlockList, isIP } from "node:net";
import { getCorsHeaders } from "./auth-origins.js";

// https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6
const edge = new BlockList();
for (const cidr of [
  "173.245.48.0/20","103.21.244.0/22","103.22.200.0/22","103.31.4.0/22",
  "141.101.64.0/18","108.162.192.0/18","190.93.240.0/20","188.114.96.0/20",
  "197.234.240.0/22","198.41.128.0/17","162.158.0.0/15","104.16.0.0/13",
  "104.24.0.0/14","172.64.0.0/13","131.0.72.0/22","2400:cb00::/32",
  "2606:4700::/32","2803:f800::/32","2405:b500::/32","2405:8100::/32",
  "2a06:98c0::/29","2c0f:f248::/32"
]) {
  const [ip, bits] = cidr.split("/");
  edge.addSubnet(ip, Number(bits), isIP(ip) === 4 ? "ipv4" : "ipv6");
}

function normalize(value) {
  const ip = (value || "").trim().replace(/^::ffff:(?=\d+\.)/i, "");
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) === 6 && !ip.includes("%")) return new URL("http://[" + ip + "]").hostname.slice(1,-1);
}

export function playbackRoute(request) {
  if (request.method === "OPTIONS") return false;
  const path = new URL(request.url).pathname.replace(/^\/v2(?=\/api\/)/, "");
  return /^\/(watch|stream)\//.test(path) ||
    /^\/(?:api\/anime\/)?oppai\/(?:[\da-fA-F]{24}|\d+)\/\d+\/?$/.test(path) ||
    /^\/api\/anime\/(?:[\da-fA-F]{24}|\d+)\/watch\/\d+\/?$/.test(path) ||
    path === "/api/watch";
}

export function createPlaybackLimit(env = {}, clock = Date.now, capacity = 20000) {
  const enforce = env.PLAYBACK_RATE_MODE === "enforce";
  const proxies = new Set((env.PLAYBACK_TRUSTED_PROXIES || "").split(",").map(normalize).filter(Boolean));
  const clients = new Map();
  let stats = {};
  const count = key => stats[key] = (stats[key] || 0) + 1;
  function check(request, peer) {
    if (!playbackRoute(request)) return;
    const h = request.headers;
    let ip = normalize(peer);
    // Only a configured reverse proxy that appends the real peer can supply this hop.
    if (proxies.has(ip)) ip = normalize(h.get("x-forwarded-for")?.split(",").at(-1));
    if (ip && edge.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6")) {
      ip = normalize(h.get("cf-connecting-ip"));
      if (ip) count("cloudflare");
    } else if (ip && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|f[cd][\da-f]{2}:)/.test(ip)) {
      // An unknown Docker gateway must never rate-limit the entire site.
      ip = undefined;
    } else if (ip) count("direct");
    if (!ip) { count("unresolved"); return; }

    const now = clock();
    let state = clients.get(ip);
    clients.delete(ip);
    if (!state) {
      if (clients.size >= capacity) clients.delete(clients.keys().next().value);
      state = { times: [], until: 0 };
    }
    clients.set(ip, state);
    if (now >= state.until) {
      while (state.times.length && state.times[0] <= now - 60000) state.times.shift();
      if (state.times.length < 30) { state.times.push(now); return; }
      state.until = now + 60000;
      state.times.length = 0;
    }
    count(enforce ? "blocked" : "wouldBlock");
    if (!enforce) return;
    return Response.json({error:"Too many playback requests"}, {status:429, headers:{
      ...getCorsHeaders(request), "Cache-Control":"no-store", "CDN-Cache-Control":"no-store",
      "Retry-After":String(Math.ceil((state.until-now)/1000))
    }});
  }
  function report() {
    const now = clock();
    for (const [ip, state] of clients) {
      if (state.until > now || state.times.at(-1) > now - 60000) break;
      clients.delete(ip);
    }
    const result = stats;
    stats = {};
    return result;
  }
  return {check, report};
}
