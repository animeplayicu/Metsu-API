import test from "node:test";
import assert from "node:assert/strict";
import { selectHls } from "../providers/reanime-sources.js";
import { createStreamCheck } from "../providers/reanime-check.js";

const player = "https://flixcloud.cc/e/example?v=";
const raw = { status: "success", data: [
  { anilist_id: 21, episode: 1, audio: "dual", player_url: player + "1" }
] };
const fallback = { success: true, servers: [1, 2].map(n => ({
  serverName: "HD-" + n, dataType: "sub", dataLink: player + n
})) };

test("tries distinct Czech catalog entries after all first catalog streams fail", async () => {
  const seen = [];
  const result = await selectHls(21, 1, "sub", async server => {
    seen.push(server.dataLink);
    if (server.dataLink !== player + "3") throw Error("unavailable");
    return { url: "master.m3u8" };
  }, async url => {
    if (url.includes("/videos/raw")) return Response.json(raw);
    if (url.includes("reanime.bz")) return Response.json(fallback);
    return Response.json({ success: true, servers: [
      ...fallback.servers, { dataType: "sub", dataLink: player + "3" }
    ] });
  });
  assert.equal(result.stream.url, "master.m3u8");
  assert.deepEqual(seen, [player + "1", player + "2", player + "3"]);
});

test("FlixCloud first, correct dub selection, no second catalog request", async () => {
  const calls = [];
  const result = await selectHls(21, 1, "dub", async s => {
    assert.equal(s.dataLink, player + "1&a=1");
    return { url: "master.m3u8" };
  }, async url => { calls.push(url); return Response.json(raw); });
  assert.deepEqual(calls, ["https://flixcloud.cc/videos/raw?anilist_id=21&episode=1"]);
  assert.equal(result.source, "flixcloud");
});

test("failed direct HLS uses ReAnime and returns first working server", async () => {
  const calls = [];
  const attempts = [];
  const result = await selectHls("21", 1, "sub", async s => {
    attempts.push(s.dataLink);
    if (s.serverName === "HD-1") throw Error("missing segment");
    return { url: "master.m3u8" };
  }, async url => {
    calls.push(url);
    return Response.json(calls.length === 1 ? raw : fallback);
  });
  assert.equal(result.source, "reanime");
  assert.equal(result.server.serverName, "HD-2");
  assert.deepEqual(attempts, [player + "1", player + "2"]);
  assert.equal(calls[1], "https://reanime.bz/api/flix/21/1");
});

test("wrong episode and unavailable audio never return an embed as HLS", async () => {
  let count = 0;
  await assert.rejects(selectHls(21, 2, "dub", async () => { count++; },
    async url => Response.json(url.includes("/videos/raw") ? raw : fallback)), { status: 502 });
  assert.equal(count, 0);
});

test("invalid AES key rejects a playlist even if the segment exists", async () => {
  const check = createStreamCheck(() => "/proxy?url=https://example.org/master", async req => {
    if (req.url.endsWith("/key")) return new Response(new Uint8Array(12));
    return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/proxy?url=https://example.org/key"\n/proxy?url=https://example.org/chunk',
      { headers: { "content-type": "application/vnd.apple.mpegurl" } });
  });
  assert.equal(await check({ url: "test" }), false);
});
