const pending = new Map();
const failures = new Map();
const limits = new Map();
const managed = new Set(["bee", "meg", "ree", "kite", "sun", "pam", "gg", "cloud"]);

function remember(map, key, value) {
  if (!map.has(key) && map.size >= 512) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function limited(host) {
  if (limits.get(host) > Date.now()) return true;
  limits.delete(host);
  return false;
}

export function observeLimit(host, response) {
  if (response.status !== 429) return;
  const raw = response.headers.get("retry-after")?.trim() || "";
  const now = Date.now();
  const until = /^\d+$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw);
  remember(limits, host, Math.max(limits.get(host) || 0, until > now ? until : now + 120000));
}

// Scope failures to one episode/audio. A missing episode cannot disable a provider.
export function playbackAttempt(server, scope, auto, run) {
  if (!managed.has(server)) return run();
  const key = JSON.stringify([server, ...scope]);
  const previous = failures.get(key);
  if (auto && previous?.until > Date.now()) return null;
  if (pending.has(key)) return pending.get(key);
  const task = Promise.resolve().then(run).then(result => {
    if (result?.sources?.length) failures.delete(key);
    return result;
  }).catch(error => {
    const now = Date.now();
    const code = error.upstream || error.status;
    if (code !== 404 && code !== 410) {
      const repeated = previous && now - previous.at < 120000;
      const until = repeated || code === 429 ? now + 120000 : 0;
      remember(failures, key, { at: now, until });
      if (until) console.warn("[playback-cooldown]", server, scope[0], scope[1], scope[2], "120s");
    }
    throw error;
  }).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}
