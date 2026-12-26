import test from "node:test";
import assert from "node:assert/strict";
process.env.CACHE_ENABLED = "true";
process.env.DISK_CACHE_ENABLED = "false";
delete process.env.UPSTASH_REDIS_REST_URL;
const {resolvePamSeries} = await import("../providers/anipm.js");

test("Pam overlaps independent lookups and keeps session data out of the series cache", async () => {
  const calls = [];
  let release;
  const media = new Promise(resolve => { release = resolve; });
  const services = {
    getMedia: async () => { calls.push("media"); return media; },
    requestJson: async () => { calls.push("partner"); return {data:{url:"series-77-abc"}}; },
    bootstrap: async (series, ep, audio) => {
      calls.push([series.id,ep,audio]);
      return {core:{anilistId:21,episodes:[{number:1}]},settlarSelection:"test-only"};
    }
  };
  const pending = resolvePamSeries(21, {}, services);
  assert.deepEqual(calls, ["media","partner"]);
  release({id:21});
  const result = await pending;
  assert.equal(result.firstSub.settlarSelection,"test-only");
  const hit = await resolvePamSeries(21, {}, services);
  assert.equal(hit.series.id,"77");
  assert.ok(!JSON.stringify(hit).includes("test-only"));
  assert.deepEqual(calls,["media","partner",["77",1,"sub"]]);
});

test("Pam rejects mismatched AniList identity even if metadata fails", async () => {
  let lookups = 0;
  await assert.rejects(resolvePamSeries(20, {}, {
    getMedia:async()=>{ lookups++; throw Error("offline"); },
    requestJson:async()=>({data:{}}),
    bootstrap:async()=>({core:{anilistId:21,episodes:[{}]}})
  }),/without metadata/);
  assert.equal(lookups,1);
});
