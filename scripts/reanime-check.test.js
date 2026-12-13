import assert from "node:assert/strict";
import { test } from "node:test";
import { createStreamCheck } from "../providers/reanime-check.js";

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
