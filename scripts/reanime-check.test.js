import assert from "node:assert/strict";
import { test } from "node:test";
import { createStreamCheck } from "../providers/reanime-check.js";

test("no fallback is returned when every quality fails", async () => {
  const path = file => "/proxy?url=https://missing.example/" + file;
  const tried = [];
  let selected = false;
  const check = createStreamCheck(() => path("master"), async req => {
    if (req.url.endsWith("/master")) {
      return new Response("#EXTM3U\n" + ["high", "high", "low"].map(name =>
        "#EXT-X-STREAM-INF:BANDWIDTH=2000\n" + path(name)).join("\n"));
    }
    tried.push(new URL(req.url).searchParams.get("url"));
    return new Response(null, { status: 404 });
  }, undefined, () => { selected = true; });
  assert.equal(await check({ url: "master" }), false);
  assert.deepEqual(tried, ["https://missing.example/high", "https://missing.example/low"]);
  assert.equal(selected, false);
});

test("a child playlist with generic MIME is followed, not counted as video", async () => {
  for (const status of [200, 404]) {
    const seen = [];
    const path = name => "/proxy?url=https://generic.example/" + name + status;
    const check = createStreamCheck(() => path("master"), async req => {
      const file = new URL(new URL(req.url).searchParams.get("url")).pathname;
      seen.push(file);
      if (file.startsWith("/master")) return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n" + path("variant"));
      if (file.startsWith("/variant")) return new Response("#EXTM3U\n#" + "x".repeat(200) + "\n#EXTINF:6,\n" + path("segment"));
      return new Response(new Uint8Array(512), { status });
    });
    assert.equal(await check({ url: "master" }), status === 200);
    assert.equal(seen.length, 3);
  }
});

test("a master variant must resolve to a playlist, not an arbitrary binary body", async () => {
  const check = createStreamCheck(() => "/proxy?url=https://binary.example/list", async req =>
    req.url.endsWith("/list")
      ? new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n/proxy?url=https://binary.example/variant")
      : new Response(new Uint8Array(512)));
  assert.equal(await check({ url: "master" }), false);
});

test("a failed segment must not suppress a refreshed URL at the same path", async () => {
  const checks = [];
  const run = token => createStreamCheck(() => "/proxy?url=https://media.example/list", async req => {
    const target = new URL(new URL(req.url).searchParams.get("url"));
    if (target.pathname === "/list") {
      const next = encodeURIComponent("https://media.example/segment?token=" + token);
      return new Response("#EXTM3U\n#EXTINF:4,\n/proxy?url=" + next);
    }
    checks.push(target.search);
    return token === "old" ? new Response(null, { status: 403 }) : new Response(new Uint8Array(512));
  })({ url: "list" });
  assert.equal(await run("old"), false);
  assert.equal(await run("old"), false);
  assert.equal(await run("fresh"), true);
  assert.deepEqual(checks, ["?token=old", "?token=fresh"]);
});

function fixture(segment) {
  const path = name => "/proxy?url=https://cdn.example/" + name;
  let count = 0;
  const check = createStreamCheck(s => path(s.url), async request => {
    count++;
    const target = new URL(request.url).searchParams.get("url");
    if (target.endsWith("/chunk")) return segment();
    const next = target.endsWith("/master") ? "variant" : "chunk";
    return new Response("#EXTM3U\n" + path(next), {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" }
    });
  });
  return { check, count: () => count };
}

test("accepts encrypted chunks and shares duplicate probes", async () => {
  const { check, count } = fixture(() => new Response(new Uint8Array(512), {
    headers: { "Content-Type": "image/webp" }
  }));
  const run = () => check({ url: "master" });
  assert.deepEqual(await Promise.all([run(), run()]), [true, true]);
  assert.equal(count(), 3);
});

test("rejects error pages, missing segments and empty bodies", async () => {
  for (const segment of [
    () => new Response("<html>" + " ".repeat(300)),
    () => new Response(null),
    () => Response.json({ error: "missing" }),
    () => new Response(null, { status: 404 })
  ]) {
    const { check, count } = fixture(segment);
    assert.equal(await check({ url: "master" }), false);
    assert.equal(count(), 3);
  }
});
