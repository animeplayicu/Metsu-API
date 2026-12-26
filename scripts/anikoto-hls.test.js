import test from "node:test";
import assert from "node:assert/strict";
import { resolveHls, cachedHls, validatePlaylist, embedId } from "../providers/anikoto-hls.js";

const options = { id: 10, mal: 20, episode: 1, audio: "sub", saved: 30,
  scrape: () => { throw Error("unexpected scraper call"); } };

test("MAL wins without waiting for AniList; pending request is cancelled", async () => {
  let cancelled = false;
  const result = await resolveHls(options, async (url, signal) => {
    if (url.endsWith("/ani/10/1/sub")) return new Promise((_, reject) => {
      signal.addEventListener("abort", () => { cancelled = true; reject(signal.reason); });
    });
    assert.ok(url.endsWith("/mal/20/1/sub"));
    return {};
  });
  assert.equal(result.kind, "mal");
  assert.ok(cancelled);
});

test("AniList works without any MAL mapping", async () => {
  const result = await resolveHls({ ...options, mal: async () => null }, async () => ({}));
  assert.equal(result.kind, "ani");
});

test("verified episode ID follows direct misses, then website; refresh ignores misses", async () => {
  const calls = [];
  const params = { ...options, audio: "dub", scrape: () => "site" };
  const probe = async url => {
    calls.push(new URL(url).pathname);
    if (url.endsWith("/s-2/30/dub")) return {};
    throw Error("HTTP 404");
  };
  assert.equal((await resolveHls(params, probe)).kind, "s-2");
  assert.deepEqual(calls, ["/stream/ani/10/1/dub", "/stream/mal/20/1/dub", "/stream/s-2/30/dub"]);
  calls.length = 0;
  assert.equal(await resolveHls(params, async url => { calls.push(url); throw Error("unavailable"); }), "site");
  assert.equal(calls.length, 1);
  assert.equal((await resolveHls({ ...params, refresh: true }, async () => ({}))).kind, "ani");
  assert.equal(embedId("https://megaplay.buzz/stream/s-2/30/dub?s=bcdn", "dub"), 30);
  assert.equal(embedId("https://megaplay.buzz/stream/s-2/30/dub", "sub"), null);
});

test("HLS validation rejects HTML, empty playlists and HTTP errors", async t => {
  const fixture = ["<html>blocked", "#EXTM3U", null,
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000\nchild.m3u8", "#EXTM3U\n#EXTINF:2,\nchunk.ts", "#EXTM3U\n#EXTINF:2,\nchunk.ts"];
  t.mock.method(globalThis, "fetch", async path => {
    if (path.endsWith(".ts")) return new Response(new Uint8Array(188));
    const text = fixture.shift();
    return new Response(text, { status: text ? 200 : 404 });
  });
  for (let i = 0; i < 3; i++) await assert.rejects(validatePlaylist("https://example.org/master", "ref"));
  await validatePlaylist("https://example.org/master", "ref");
  await validatePlaylist("https://example.org/master", "ref");
});

test("simultaneous requests share work, expired streams refresh and errors are not cached", async t => {
  let n = 0, now = 100;
  t.mock.method(Date, "now", () => now);
  const run = () => cachedHls("example", false, async () => {
    if (++n === 1) return { error: "no stream" };
    return { stream_url: "url-" + n, streams: [{ type: "hls" }] };
  });
  await run();
  await Promise.all([run(), run()]);
  assert.equal((await run()).stream_url, "url-2");
  now += 31000;
  assert.equal((await run()).stream_url, "url-3");
});

test("shared master uses redirect base, skips broken variant and rejects empty media", async t => {
  const calls = [];
  const url = "https://example.org/master";
  const signal = new AbortController().signal;
  t.mock.method(globalThis, "fetch", async path => {
    if (path.endsWith(".ts")) return new Response(new Uint8Array(188));
    calls.push(path);
    if (path !== url) return new Response(calls.length === 3 ? "#EXTM3U\n#EXTINF:2,\ns.ts" : "#EXTM3U");
    const r = new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=10\na\n#EXT-X-STREAM-INF:BANDWIDTH=20\nb");
    Object.defineProperty(r, "url", { value: url + "/index" });
    return r;
  });
  const run = () => validatePlaylist(url, "ref", signal);
  await Promise.all([run(), run()]);
  assert.deepEqual(calls, [url, url + "/a", url + "/b"]);
  await assert.rejects(run(), /Invalid HLS/);
});

test("broken first segment selects working variant and rejects HTML on the next attempt", async t => {
  t.mock.method(console, "warn", () => {});
  let broken = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/master")) return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na\n#EXT-X-STREAM-INF:BANDWIDTH=2\nb");
    if (!url.endsWith(".ts")) return new Response("#EXTM3U\n#EXTINF:1,\n" + url + ".ts");
    assert.equal(options.headers.Range, "bytes=0-1023");
    if (url.endsWith("a.ts")) return new Response(null,{status:404});
    return new Response(broken ? "<html>" + "x".repeat(200) : new Uint8Array(188), {status:206});
  });
  const run = () => validatePlaylist("https://example.org/master","ref");
  assert.equal(await run(),"https://example.org/b");
  broken = true;
  await assert.rejects(run());
});
