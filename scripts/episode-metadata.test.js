import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

process.env.CACHE_ENABLED = "true";
process.env.DISK_CACHE_ENABLED = "false";
delete process.env.UPSTASH_REDIS_REST_URL;
let views = 7;
globalThis.testViews = () => views;
registerHooks({ load(url, context, next) {
  if (url.endsWith("/core/views.js")) return {
    format: "module", shortCircuit: true,
    source: "export async function getAnimeViewsMap(){return new Map([[1, globalThis.testViews()]])} export function handleEpisodeViews(){throw Error('unexpected write')}"
  };
  return next(url, context);
}});
const { mergeRecent, syncRecent } = await import("../core/episode-sync.js");
const { publishRecent, readEpisodes, saveEpisodes, revision } = await import("../core/episode-store.js");
const { handleOgRoutes } = await import("../core/og-routes.js");
const { encodeOgId } = await import("../core/og-id.js");
const { getOgEpisodes } = await import("../core/og-episodes.js");
const date = "2025-01-01T00:00:00Z";
const item = { anilistId: 999001, episode: 1, title: "Series", addedAt: date, sub: true, dub: false };
const response = data => Response.json(data);
async function route(path) {
  const url = new URL("http://localhost" + path);
  const r = await handleOgRoutes(new Request(url), {}, url.pathname, url);
  assert.equal(r.status, 200);
  return [await r.json(), r.headers.get("cache-control")];
}

test("deduplicates nested episodes and skips future, unavailable and adult entries", () => {
  const rows = mergeRecent([item, { ...item, episode: 2, addedAt: "2099-01-01" },
    { ...item, anilistId: 123, adult: true }, { ...item, episode: 3, sub: false }],
    [{ anilist_id: item.anilistId, episode: { episode_number: 1, aired: date, thumbnail: "still", dubbed: true } }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].still, "still");
  assert.ok(rows[0].sub && rows[0].dub);
});

test("only changes invalidate, stale writes cannot undo a DUB update", () => {
  const id = 777777;
  const rows = mergeRecent([{ ...item, anilistId: id }], []);
  assert.ok(publishRecent(rows));
  const v = revision(id);
  saveEpisodes(id, [{ ep_num: 1 }], 100, v);
  publishRecent(rows);
  assert.equal(revision(id), v);
  assert.ok(readEpisodes(id).expiresAt > Date.now());
  publishRecent([{ ...rows[0], dub: true }]);
  saveEpisodes(id, [{ ep_num: 2 }], 100, v);
  assert.equal(readEpisodes(id).expiresAt, 0);
  assert.equal(readEpisodes(id).episodes[0].ep_num, 1);
});

test("recent aliases paginate one feed, preserve prior rows on outage", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/recent?")) return response({ data: [item, item, { ...item, episode: 3 }] });
    return response({ data: { Page: { media: [] } } });
  });
  await syncRecent(true);
  const [a, headers] = await route("/v2/api/anime/recent?limit=2");
  const [b] = await route("/api/recent?page=2&per_page=2");
  assert.match(headers, /max-age=30, s-maxage=300,/);
  for (const path of ["/recent", "/api/recent", "/api/anime/recent", "/v2/api/recent", "/v2/api/anime/recent"]) {
    const [, cache] = await route(path);
    assert.equal(cache, headers);
    assert.equal((await route(path + "?page=99"))[1], "no-store");
  }
  Date.now.mock.mockImplementation(() => now + 60000);
  assert.match((await route("/recent"))[1], /s-maxage=300,/);
  assert.equal(a.total, 3);
  assert.equal(b.has_next_page, false);
  assert.equal(new Set([...a.results,...b.results].map(x => x.anilist_id + ":" + x.ep_num)).size, 3);
  globalThis.fetch.mock.mockImplementation(async () => { throw Error("offline"); });
  assert.equal((await syncRecent(true)).length, 3);
});

test("episode aliases use exact match, preserve gaps, refresh views and merge new SUB", async t => {
  const id = 999002;
  let calls = 0;
  const slugs = [];
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/series/")) {
      calls++;
      return response({ data: { anilistId: id, title: "Demo", status: "Finished", episodes: {total: 3},
        episodeList: [1,3].map(number => ({ number, available: {sub:true} })) } });
    }
    if (url.includes("/search?")) return response({ results: [
      {anilist_id: 4, anime_id: "wrong"}, {anilist_id: id, anime_id: "correct"}] });
    if (url.includes("/episodes?")) {
      slugs.push(url);
      return response({data:[{episode_number:1, thumbnail:"still", dubbed:true, playable:true}]});
    }
    return response({});
  });
  const [[a,headers],[b]] = await Promise.all([route("/api/anime/" + id + "/episodes"),
    route("/v2/api/anime/eps/" + encodeOgId(id))]);
  assert.equal(calls, 1);
  assert.match(slugs[0], /correct/);
  assert.deepEqual(a,b);
  assert.deepEqual(a.map(x=>x.number),[1,3]);
  assert.equal(a[0].views,7);
  assert.equal(a[0].dub,true);
  assert.match(headers,/s-maxage=(59|60),/);
  views++;
  assert.equal((await getOgEpisodes(id)).episodes[0].views,8);
  assert.equal(readEpisodes(id).episodes[0].views,0);
  publishRecent(mergeRecent([{...item,anilistId:id,episode:2}],[]));
  assert.deepEqual((await getOgEpisodes(id)).episodes.map(x=>x.number),[1,2,3]);
  assert.equal(calls, 2, "new release invalidates the prior series");
  const [audio] = await route("/api/anime/audio/" + id);
  assert.equal(audio.subCount,3);
  assert.equal(audio.dubCount,1);
  assert.equal(calls, 2, "audio reuses the newly refreshed series");
});

const { episodeLifetime } = await import("../core/episode-expiry.js");
test("airing tiers never exceed the earliest known release", () => {
  const now = Date.now();
  const event = seconds => ({ number: 8, at: now + seconds * 1000 });
  for (const [seconds, ttl] of [[518400,86400],[172800,43200],[25200,10800],
      [7200,1800],[1200,300],[120,60],[17,17],[0.2,0],[-10,60]]) {
    assert.equal(episodeLifetime([event(seconds)], 7, now), ttl);
  }
  assert.equal(episodeLifetime([event(500000),event(9)],7,now),9);
  assert.equal(episodeLifetime([event(500000)],6,now),120);
  assert.equal(episodeLifetime([],7,now),300);
});

test("route returns remaining TTL on cache hits and clamps browser to airing", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const id = 999003;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/series/")) return response({data:{anilistId:id,title:"Test",status:"Releasing",
      episodeList:[{number:1,available:{sub:true}}]}});
    if (url.endsWith("/schedule")) return response({data:[{anilistId:id,episode:2,kind:"sub",airingAt:new Date(now+45000).toISOString()},
      {anilistId:id,episode:1,kind:"dub",airingAt:new Date(now+17000).toISOString()}]});
    return response({});
  });
  const path = "/v2/api/anime/eps/" + id;
  assert.match((await route(path))[1], /max-age=30, s-maxage=45,/);
  assert.match((await route("/api/anime/audio/"+id))[1], /s-maxage=17,/);
  Date.now.mock.mockImplementation(() => now + 40000);
  assert.match((await route(path))[1], /max-age=5, s-maxage=5,/);
  Date.now.mock.mockImplementation(() => now + 46000);
  assert.match((await route(path))[1], /s-maxage=60,/);
});

test("complete finished list gets 30 days without schedule fetch", async t => {
  const id = 999004;
  const now = Date.now();
  t.mock.method(Date,"now",()=>now);
  t.mock.method(globalThis,"fetch",async url => {
    if (url.includes("/series/")) return response({data:{anilistId:id,title:"Demo",status:"Finished",
      episodes:{total:1},episodeList:[{number:1,thumbnail:"https://example.org/still",available:{sub:true}}]}});
    return response({});
  });
  assert.match((await route("/eps/"+id))[1], /max-age=30, s-maxage=2592000,/);
  assert.ok(!globalThis.fetch.mock.calls.some(c=>c.arguments[0].includes("schedule")));
});

test("exact episode uses ReAnime dub and incomplete sources cannot confirm a negative", async t => {
  const id = 999079;
  let loads = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/series/")) return response({data:{anilistId:id,title:"Demo",status:"Finished",
      episodeList:[1,2,3].map(number=>({number,available:{sub:true,dub:false}}))}});
    if (url.includes("/search?")) return response({results:[{anilist_id:id,anime_id:"demo"}]});
    if (url.includes("/anime/demo/episodes")) {
      loads++;
      return response({data:[{episode_number:1,subbed:true,dubbed:true},
        {episode_number:2,subbed:true,dubbed:false},{episode_number:3,playable:false,dubbed:true}]});
    }
    return response({});
  });
  const [one] = await route("/api/anime/audio/"+id+"/1");
  assert.equal(one.dub,true);
  assert.equal(one.sources.reanime.dub,true);
  const [two] = await route("/api/anime/audio/"+id+"/2");
  assert.equal(two.dub,false);
  assert.equal(two.dubKnown,true);
  const [three,cache] = await route("/api/anime/audio/"+id+"/3");
  assert.equal(three.dubKnown,false);
  assert.match(cache,/s-maxage=30,/);
  assert.equal(loads,1);
});

test("finished info, audio aliases and schedule use their own edge lifetimes", async t => {
  const id = 999005;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.includes("graphql.anilist.co")) {
      if (String(init?.body || "").includes("airingSchedules")) {
        return response({data:{Page:{airingSchedules:[{id:1,episode:1,airingAt:Math.floor(Date.now()/1000),media:{id,title:{english:"Demo"},isAdult:false}}]}}});
      }
      return response({data:{Media:{id,status:"FINISHED",title:{english:"Demo"}}}});
    }
    if (url.includes("/series/")) return response({data:{anilistId:id,title:"Demo",status:"Finished",
      episodeList:[{number:1,available:{sub:true,dub:true}}]}});
    return response({});
  });
  assert.match((await route("/v2/api/anime/info/"+id))[1], /s-maxage=2592000,/);
  assert.match((await route("/api/anime/audio/"+id))[1], /s-maxage=604800,/);
  assert.match((await route("/v2/api/anime/subdub/"+id+"/1"))[1], /s-maxage=604800,/);
  assert.equal((await route("/api/anime/audio/"+id+"/2"))[1], "no-store");
  assert.match((await route("/v2/api/anime/schedule"))[1], /s-maxage=900,/);
});
