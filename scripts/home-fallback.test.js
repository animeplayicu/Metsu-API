import test from "node:test";
import assert from "node:assert/strict";

process.env.CACHE_ENABLED = "true";
process.env.DISK_CACHE_ENABLED = "false";
delete process.env.UPSTASH_REDIS_REST_URL;
const { handleOgRoutes } = await import("../core/og-routes.js");

test("home shares refreshes, recovers from 403 and bounds fallback lifetime", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  let online = true;
  let recovered = false;
  const card = {
    title: { english: "Demo" },
    cover_image: { large: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx21-test.jpg" }
  };
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    if (url.includes("graphql.anilist.co")) {
      if (!recovered) return new Response("", { status: 403 });
      return Response.json({ data: { trending: { media: [{ id: 22, title: card.title }] } } });
    }
    if (!online) throw Error("offline");
    return Response.json({ data: [{ mal_id: 21, title: "Demo", images: { jpg: { large_image_url: card.cover_image.large } } }] });
  });
  const url = new URL("https://example.org/v2/api/anime/home");
  const load = () => handleOgRoutes(new Request(url), {}, url.pathname, url);
  const [first, second] = await Promise.all([load(), load()]);
  assert.equal(calls, 5);
  assert.equal(first.headers.get("X-Home-Source"), "jikan");
  assert.match(first.headers.get("cache-control"), /max-age=300, s-maxage=300,/);
  assert.deepEqual((await second.json()).trending.map(x => x.anilist_id), [21]);
  now += 200000;
  assert.match((await load()).headers.get("cache-control"), /max-age=100, s-maxage=100,/);
  online = false;
  now += 101000;
  assert.equal((await load()).headers.get("X-Home-Source"), "snapshot");
  now += 86400000;
  const failed = await load();
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  recovered = true;
  now += 31000;
  const fresh = await load();
  assert.equal(fresh.headers.get("X-Home-Source"), "anilist");
  assert.match(fresh.headers.get("cache-control"), /max-age=300, s-maxage=86400,/);
  assert.match(fresh.headers.get("Cloudflare-CDN-Cache-Control"), /max-age=86400,/);

  // Hold the upstream response open while multiple readers hit the refresh window.
  const pending = Promise.withResolvers();
  const beforeRefresh = calls;
  globalThis.fetch.mock.mockImplementation(() => {
    calls++;
    return pending.promise;
  });
  now += 82799000;
  await load();
  assert.equal(calls, beforeRefresh);
  now += 1000;
  const readers = await Promise.all([load(), load(), load()]);
  for (const response of readers) {
    assert.equal((await response.json()).trending[0].anilist_id, 22);
  }
  assert.equal(calls, beforeRefresh + 1);
  now += 3601000;
  const expired = load();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, beforeRefresh + 1);
  pending.resolve(Response.json({ data: { trending: { media: [{ id: 23, title: card.title }] } } }));
  assert.equal((await (await expired).json()).trending[0].anilist_id, 23);
  assert.equal((await (await load()).json()).trending[0].anilist_id, 23);
  assert.equal(calls, beforeRefresh + 1);
});
