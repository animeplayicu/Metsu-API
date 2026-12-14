import { signProxyUrl } from "../proxy/_worker.js";

const pending = new Map();
const cache = new Map();
const retryAt = new Map();

function backoff(header) {
  const seconds = Number(header);
  const delay = seconds > 0 ? seconds * 1000 : Date.parse(header) - Date.now();
  return Date.now() + (delay > 0 ? delay : 60000);
}

async function load(target, relay, env, timeout) {
  let endpoint = target.href;
  const headers = { Accept: "application/json" };
  if (relay) {
    const url = new URL(relay);
    if (url.protocol !== "https:" || url.username || url.password) throw Error("Invalid catalog proxy");
    url.searchParams.set("url", endpoint);
    endpoint = await signProxyUrl(url.href, env.PROXY_SECRET || globalThis.process?.env?.PROXY_SECRET);
    headers.Origin = "https://animetsu.site";
  }
  const response = await fetch(endpoint, {
    headers, redirect: "error", signal: AbortSignal.timeout(timeout)
  });
  if (!response.ok) {
    const retry = response.headers.get("retry-after");
    if (response.status === 429 || (response.status === 503 && retry)) {
      retryAt.set(target.hostname, backoff(retry));
    }
    await response.body?.cancel();
    return { status: response.status };
  }
  const data = await response.json();
  return { status: 200, data };
}

// Cache only public catalog entries. Playback tokens and manifests never enter this cache.
export async function catalogResponse(input, env = {}, timeout = 6000) {
  const target = new URL(input);
  if (target.protocol !== "https:" || target.username || target.password ||
      !(target.host === "flixcloud.cc" && target.pathname === "/videos/raw" ||
        ["reanime.bz", "reanime.cz"].includes(target.host) && /^\/api\/flix\/\d+\/\d+$/.test(target.pathname))) {
    throw Error("Unexpected catalog target");
  }
  const relay = (env.FLIX_CATALOG_PROXY || globalThis.process?.env?.FLIX_CATALOG_PROXY ||
    env.CF_PROXY_RELAY || globalThis.process?.env?.CF_PROXY_RELAY || "").trim();
  const key = relay + "|" + target.href;
  const hit = cache.get(key);
  if (hit?.until > Date.now()) return Response.json(hit.data);
  if (retryAt.get(target.hostname) > Date.now()) return new Response(null, { status: 429 });
  if (!pending.has(key)) {
    const task = load(target, relay, env, timeout).then(result => {
      const body = result.data;
      const valid = target.host === "flixcloud.cc"
        ? body?.status === "success" && Array.isArray(body.data) && body.data.length
        : body?.success && Array.isArray(body.servers) && body.servers.length;
      if (valid) {
        if (cache.size >= 512) cache.delete(cache.keys().next().value);
        cache.set(key, { data: body, until: Date.now() + 300000 });
      }
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
  }
  const { status, data } = await pending.get(key);
  return status === 200 ? Response.json(data) : new Response(null, { status });
}

export async function getFlixCatalog(id, episode, env, timeout) {
  const response = await catalogResponse("https://reanime.cz/api/flix/" + id + "/" + episode, env, timeout);
  return response.ok ? response.json() : null;
}
