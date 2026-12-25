import test from "node:test";
import assert from "node:assert/strict";
import { isoWeek, scheduledTimes, applyTimetable } from "../core/animeschedule.js";

const at = Date.now();
const item = { anilist_id: 21, title: { english: "Demo" }, ep_num: 7, air_type: "sub", airing_at: at };
const row = { title: "Demo", episodeNumber: 7, episodeDate: new Date(at + 60000).toISOString(), airType: "sub" };

test("ISO week and calendar year boundary", () => {
  assert.deepEqual(isoWeek("2021-01-01"), {year:2020, week:53});
  assert.deepEqual(isoWeek("2024-12-30"), {year:2025, week:1});
});
test("preserve IDs, ambiguous titles, audio and delayed status", () => {
  const dub = {...item, air_type:"dub"};
  const result = applyTimetable([item,dub],[{...row,airingStatus:"delayed-air"}]);
  assert.equal(result[0].delayed,"Delayed");
  assert.equal(result[0].airing_at,at+60000);
  assert.equal(result[0].anilist_id,21);
  assert.equal(result[1],dub);
  assert.equal(applyTimetable([item,{...item,anilist_id:22}],[row])[0],item);
  assert.equal(applyTimetable([item],[{...row,anilistId:22}])[0],item);
});
test("no token skips network, signed weekly calls shared, 401 keeps original time", async t => {
  const original = process.env.ANIMESCHEDULE_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.ANIMESCHEDULE_TOKEN;
    else process.env.ANIMESCHEDULE_TOKEN = original;
  });
  delete process.env.ANIMESCHEDULE_TOKEN;
  let calls = 0;
  t.mock.method(globalThis,"fetch",async (url,opts) => {
    calls++;
    assert.equal(opts.headers.Authorization,"Bearer test");
    assert.equal(new URL(url).searchParams.get("tz"),"UTC");
    if (calls > 3) return new Response(null,{status:401});
    return Response.json(calls === 2 ? [row] : []);
  });
  const get = () => scheduledTimes([item],new Date(at));
  assert.equal((await get())[0],item);
  assert.equal(calls,0);
  process.env.ANIMESCHEDULE_TOKEN = "test";
  const [a,b] = await Promise.all([get(),get()]);
  assert.equal(a[0].airing_at,at+60000);
  assert.deepEqual(a,b);
  await get();
  assert.equal(calls,3);
  assert.equal((await scheduledTimes([item],new Date(at+17*86400000)))[0],item);
  assert.ok(calls>3);
});
