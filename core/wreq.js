const sessions = new Map();

export function getOutboundProxyUrl(env) {
  const raw =
    env?.OUTBOUND_PROXY_URL ||
    (typeof process !== "undefined" ? process.env?.OUTBOUND_PROXY_URL : "") ||
    "";
  return String(raw).trim();
}

function sessionKey(name, browser, os, proxy) {
  return `${name}:${browser}:${os}:${proxy || "direct"}`;
}

async function getSession(name, browser, os, proxy) {
  const key = sessionKey(name, browser, os, proxy);
  let current = sessions.get(key);
  if (!current) {
    current = import("wreq-js")
      .then(({ createSession }) =>
        createSession(proxy ? { browser, os, proxy } : { browser, os })
      )
      .catch((error) => {
        sessions.delete(key);
        throw error;
      });
    sessions.set(key, current);
  }
  return current;
}

export async function wreqFetch(url, options = {}) {
  const {
    session = "default",
    browser = "chrome_149",
    os = "windows",
    proxy = "",
    warm = [],
    ...request
  } = options;
  const client = await getSession(session, browser, os, proxy);
  for (const item of warm) {
    await client.fetch(item.url, {
      method: item.method ?? "GET",
      headers: item.headers,
      body: item.body,
      redirect: item.redirect ?? "follow",
    });
  }
  return client.fetch(url, request);
}

export async function closeWreqSessions() {
  const active = [...sessions.values()];
  sessions.clear();
  await Promise.all(active.map(async (current) => {
    const client = await current;
    await client.close();
  }));
}
