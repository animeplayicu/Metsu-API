import test from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { episodeTransfer } from "../core/episode-transfer.js";
import { watchLifetime, watchEdgeSeconds } from "../core/watch-cache.js";

test("legacy watch responses stay out of downstream caches even on RAM hits", async () => {
  const { cachedWatch } = await import("../index.js");
  const { _CACHE_ENABLED } = await import("../core/smartcache.js");
  let calls = 0;
  const key = "test:watch:" + Date.now();
  const fetchWatch = async () => {
    calls++;
    return Response.json({stream_url:"https://example.org/master.m3u8"}, {
      headers: {"CDN-Cache-Control":"public, max-age=900", "Cloudflare-CDN-Cache-Control":"max-age=900"}
    });
  };
  for (let i = 0; i < 2; i++) {
    const result = await cachedWatch(key, fetchWatch);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.has("cdn-cache-control"), false);
    assert.equal(result.headers.has("cloudflare-cdn-cache-control"), false);
    assert.equal((await result.json()).stream_url, "https://example.org/master.m3u8");
  }
  assert.equal(calls, _CACHE_ENABLED ? 1 : 2);
});

test("watch lifetime takes the earliest nested session deadline with margin", () => {
  const now = 1800000000000;
  const data = { sources: [{url: "/proxy?url=" + encodeURIComponent("https://example.org/a?exp=1800000090")}] };
  assert.equal(watchLifetime(data, 900000, now), 60000);
  data.subtitles = [{src:"/file?expires=1800000050000"}];
  assert.equal(watchLifetime(data, 900000, now), 20000);
  assert.equal(watchLifetime(data, 900000, now + 21000), 0);
  assert.equal(watchLifetime({}, 10800000), 900000);
  assert.equal(watchLifetime({}, 60000), 60000);
});

test("edge hits cannot restart watch lifetime", () => {
  assert.equal(watchEdgeSeconds("ree", 60000), 0);
  assert.equal(watchEdgeSeconds("pam", 999), 0);
  assert.equal(watchEdgeSeconds("sun", 65432), 65);
  assert.equal(watchEdgeSeconds("gg", 900000), 600);
});

test("episode gzip preserves JSON and respects client opt-out", async () => {
  const rows = Array(800).fill({name:"Example episode",desc:"Episode synopsis"});
  for (const encoding of ["br, gzip", "gzip;q=0", "identity"]) {
    const req = new Request("https://example.org/v2/api/anime/eps/21?compact=1", {headers:{"Accept-Encoding":encoding}});
    const response = await episodeTransfer(req, Response.json(rows));
    assert.equal(response.headers.get("vary"), "Accept-Encoding");
    if (encoding === "br, gzip") {
      assert.equal(response.headers.get("content-encoding"), "gzip");
      assert.deepEqual(JSON.parse(gunzipSync(await response.arrayBuffer())), rows);
    } else assert.deepEqual(await response.json(), rows);
  }
});
