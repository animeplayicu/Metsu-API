import assert from "node:assert/strict";
import test from "node:test";
import proxy, { signProxyUrl, isUpstreamError } from "../proxy/_worker.js";
import { createStreamCheck } from "../providers/reanime-check.js";

const env = { PROXY_SECRET: "fixture-secret" };
const origin = "http://localhost:3000";
const path = target => signProxyUrl("/proxy?url=" + encodeURIComponent(target), env.PROXY_SECRET);
const request = p => new Request(new URL(p, origin), { headers: { Origin: origin } });

// Keep the entire test process offline, including optional HTTP clients.
globalThis.caches = {};
for (const audio of ["sub", "dub"]) {
  test("signed " + audio + " playlists preserve relative paths and segment queries", async t => {
    const root = "https://media.example/" + audio + "/";
    const visited = [];
    t.mock.method(globalThis, "fetch", async url => {
      visited.push(String(url));
      const text = visited.length === 1
        ? "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nq/variant.m3u8?quality=hd"
        : "#EXTM3U\n#EXTINF:5,\n../part.ts?sig=a%2Bb%3D&n=1&n=2";
      return visited.length < 3
        ? new Response(text, { headers: { "Content-Type": "application/vnd.apple.mpegurl" } })
        : new Response(new Uint8Array(376), { headers: { "Content-Type": "video/mp2t" } });
    });
    const probe = createStreamCheck(s => path(s.url), req => proxy.fetch(req, env));
    const valid = await probe({ url: root + "master.m3u8" });
    assert.deepEqual(visited, [root + "master.m3u8", root + "q/variant.m3u8?quality=hd",
      root + "part.ts?sig=a%2Bb%3D&n=1&n=2"]);
    assert.equal(valid, true);
  });
}

test("distinguishes a local signature denial from upstream 403 and 404", async t => {
  const u = "https://media.example/file.ts";
  const denied = await proxy.fetch(request("/proxy?url=" + encodeURIComponent(u)), env);
  assert.equal(denied.status, 403);
  assert.equal(isUpstreamError(denied), false);
  let status;
  t.mock.method(globalThis, "fetch", async () => new Response("error", { status }));
  for (status of [403, 404]) {
    const r = await proxy.fetch(request(await path(u)), env);
    assert.equal(r.status, status);
    assert.equal(isUpstreamError(r), true);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
});

test("relay transport URL never becomes a playlist base or cached redirect", async t => {
  const root = "https://cometcdn.example/media/list.m3u8";
  const relay = "https://relay.example/";
  const seen = [];
  const caches = globalThis.caches;
  // Initialize in worker mode even if this test is run in isolation.
  const warm = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await proxy.fetch(request(await path("https://media.example/fixture.ts")), env);
  warm.mock.restore();
  delete globalThis.caches;
  t.after(() => { globalThis.caches = caches; });
  t.mock.method(globalThis, "fetch", async url => {
    if (url === root) return new Response(null, { status: 503 });
    const transport = new URL(url);
    seen.push(transport.searchParams.get("url"));
    const r = new Response("#EXTM3U\n#EXTINF:6,\npart.ts?seq=2", {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" }
    });
    Object.defineProperty(r, "url", { value: transport.href });
    return r;
  });
  for (let i = 0; i < 3; i++) {
    const response = await proxy.fetch(request(await path(root)), { ...env, CF_PROXY_RELAY: relay });
    const segment = (await response.text()).trim().split("\n").at(-1);
    assert.equal(new URL(segment).searchParams.get("url"), "https://cometcdn.example/media/part.ts?seq=2");
  }
  assert.deepEqual(seen, [root, root, root]);
});
