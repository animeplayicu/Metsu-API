import { pipeline } from "node:stream/promises";

export async function sendBody(body, res, signal) {
  if (!body) return res.end();
  await pipeline(body, res, { signal });
}

// Only identical, concurrent public segment GETs share work. Never retain completed data.
const pending = new Map();
function segmentKey(request) {
  const { headers, method } = request;
  if (method !== "GET" || ["range","authorization","cookie","x-proxy-secret"].some(k => headers.has(k))) return;
  const url = new URL(request.url);
  if (url.pathname !== "/proxy" || url.searchParams.has("raw")) return;
  const target = url.searchParams.get("url");
  if (!URL.canParse(target) || !/\.(ts|m4s)(\.(png|gif|webp))?$/i.test(new URL(target).pathname)) return;
  const fields = ["origin","referer","sec-fetch-mode","sec-fetch-dest","x-forwarded-proto","user-agent"];
  return JSON.stringify([request.url, ...fields.map(k => headers.get(k))]);
}

export async function serveRequest(request, run) {
  const key = segmentKey(request);
  if (!key) return run(request);
  const signal = request.signal;
  signal.throwIfAborted();
  let job = pending.get(key);
  if (!job) {
    if (pending.size >= 128) return run(request);
    const controller = new AbortController();
    job = { controller, count: 0 };
    job.promise = Promise.resolve().then(() => run(new Request(request, {signal:controller.signal})))
      .finally(() => { if (pending.get(key) === job) pending.delete(key); });
    pending.set(key, job);
  }
  if (job.count >= 8) return run(request);
  job.count++;
  let cancel;
  const closed = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, {once:true});
  });
  try {
    const response = await Promise.race([job.promise, closed]);
    signal.throwIfAborted();
    // Fan out only complete buffered media. Never share cookies or error responses.
    // Give the original to one subscriber, even for unshareable responses.
    // Otherwise N concurrent callers can make N+1 requests and orphan a body.
    if (job.count === 1 && !job.claimed) return response;
    if (response.status !== 200 || response.headers.has("set-cookie") ||
        /\b(private|no-store|no-cache)\b/i.test(response.headers.get("cache-control") || "") ||
        Number(response.headers.get("content-length")) > 4 * 1024 * 1024 ||
        !response.headers.has("content-length") ||
        !/^video\/(mp2t|iso.segment)/i.test(response.headers.get("content-type") || "")) {
      if (!job.claimed) {
        job.claimed = true;
        return response;
      }
      return run(request);
    }
    return response.clone();
  } finally {
    signal.removeEventListener("abort", cancel);
    if (--job.count === 0 && signal.aborted) {
      if (pending.get(key) === job) pending.delete(key);
      job.controller.abort();
    }
  }
}
