import test from "node:test";
import assert from "node:assert/strict";
import { partnerMedia, partnerTitle, partnerLookup } from "../core/episode-sync.js";
import { serverStatus } from "../core/og-routes.js";
import { getAudioAvailability } from "../core/og-episodes.js";
import { resolveMalGroups } from "../core/mal-links.js";

const title = anilistId => ({ anilistId, title: "Test", status: "Finished Airing" });
const row = { number: 3, available: { sub: true, dub: true } };

test("status seeds lightweight episodes and exact positive audio avoids another fetch", async t => {
  const id = 900101;
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url.split("/v1/")[1]);
    return Response.json(url.endsWith("/episodes")
      ? { title: title(id), total: 1, data: [row] } : { data: title(id) });
  });
  assert.equal(await serverStatus(id), "FINISHED");
  await Promise.all([partnerMedia(id), partnerMedia(id)]);
  const audio = await getAudioAvailability(id, 3);
  assert.ok(audio.sub && audio.dub);
  assert.deepEqual(calls, ["titles/900101", "titles/900101/episodes"]);
});

test("cold series seeds status without fetching a second list", async t => {
  const id = 900102;
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: { ...title(id), episodeList: [row] } }));
  await partnerMedia(id);
  assert.equal((await partnerTitle(id)).status, "FINISHED");
  assert.equal(mock.mock.callCount(), 1);
});

test("wrong title uses backup and incomplete episodes retry full series", async t => {
  const id = 900103;
  t.mock.method(globalThis, "fetch", async url => Response.json(
    url.endsWith("/episodes") ? { title: title(id), total: 2, data: [row] } :
    { data: { ...title(id), episodeList: [{ ...row, number: 4 }] } }));
  assert.equal(await serverStatus(id+1, partnerTitle, async () => ({ status: "RELEASING" })), "RELEASING");
  await partnerTitle(id);
  assert.equal((await partnerMedia(id)).episodeList[0].number, 4);
});

test("lookup batches 50 IDs and rejects conflicting responses", async t => {
  const sizes = [];
  t.mock.method(globalThis, "fetch", async url => {
    const ids = new URL(url).searchParams.get("mal").split(",");
    sizes.push(ids.length);
    const data = ids.reverse().map(mal => ({ query: { mal }, available: true, malId: +mal, anilistId: +mal+1 }));
    if (ids.length > 1) data.push({ ...data[0], anilistId: 42 });
    return Response.json({ data });
  });
  const ids = Array.from({ length: 51 }, (_,i) => 990000+i);
  const found = await partnerLookup("mal", ids);
  assert.equal(found.has(990049), false);
  assert.equal(found.get(990050).anilistId, 990051);
  const [a,b] = await resolveMalGroups([{mal_id:990050}], [{mal_id:990050}]);
  assert.equal(a[0].anilist_id, 990051);
  assert.deepEqual(a,b);
  assert.deepEqual(sizes, [50,1]);
});
