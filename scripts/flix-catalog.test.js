import test from "node:test";
import assert from "node:assert/strict";
import { catalogResponse, getFlixCatalog } from "../core/flix-catalog.js";
import worker from "../proxy/_worker.js";

const env = { FLIX_CATALOG_PROXY: "https://relay.example/proxy", PROXY_SECRET: "fixture" };
const raw = "https://flixcloud.cc/videos/raw?anilist_id=21&episode=1";

test("signed relay round trip, parallel and repeated calls share public JSON", async t => {
  let relay = 0, upstream = 0;
  const data = { status: "success", data: [{ anilist_id: 21, episode: 1 }] };
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.hostname === "relay.example") {
      relay++;
      assert.ok(url.searchParams.has("sig"));
      assert.equal(url.searchParams.get("url"), raw);
      return worker.fetch(new Request(url, options), env);
    }
    assert.equal(url.href, raw);
    upstream++;
    return Response.json(data);
  });
  const load = async () => (await catalogResponse(raw, env)).json();
  assert.deepEqual(await Promise.all([load(), load()]), [data, data]);
  assert.deepEqual(await load(), data);
  assert.equal(relay, 1);
  assert.equal(upstream, 1);
});

test("ReAnime catalog uses relay and never retries directly after proxy failure", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    calls.push(url.hostname);
    assert.equal(url.searchParams.get("url"), "https://reanime.cz/api/flix/21/2");
    assert.equal(options.redirect, "error");
    throw Error("relay unavailable");
  });
  await assert.rejects(getFlixCatalog(21, 2, env), /relay unavailable/);
  assert.deepEqual(calls, ["relay.example"]);
});

test("429 Retry-After pauses further requests to the same upstream", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
  for (const n of [1, 2]) {
    const r = await catalogResponse("https://reanime.bz/api/flix/21/" + n, env);
    assert.equal(r.status, 429);
  }
  assert.equal(mock.mock.callCount(), 1);
});

