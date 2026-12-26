import test from "node:test";
import assert from "node:assert/strict";

process.env.CACHE_ENABLED = "true";
process.env.DISK_CACHE_ENABLED = "false";
const { serverStatus } = await import("../core/og-routes.js");
const { getOgAnimeInfo } = await import("../core/og-catalog.js");
const { playbackAttempt } = await import("../core/playback-health.js");

test("concurrent info reads share a lookup and server list reuses the card", async t => {
  let calls = 0;
  const id = 16498;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({data:{Media:{id,status:"FINISHED",coverImage:{large:"https://example.org/a.jpg"}}}});
  });
  const results = await Promise.all(Array.from({length:10},()=>getOgAnimeInfo(id)));
  assert.equal(results[0].info.status,"FINISHED");
  assert.equal(calls,1);
  const unexpected = async () => { calls++; return null; };
  assert.equal(await serverStatus(id,unexpected,unexpected),"FINISHED");
  assert.equal(calls,1);
});

test("confirmed server status is cached before a second lookup",async()=>{
  let calls=0;
  const lookup=async()=>{calls++;return {status:"RELEASING"}};
  await Promise.all([serverStatus(21,lookup),serverStatus(21,lookup)]);
  assert.equal(await serverStatus(21,lookup),"RELEASING");
  assert.equal(calls,1);
});

test("active providers merge identical in-flight calls but isolate dub",async()=>{
  for(const server of ["ree","pam","gg","sun","cloud"]){
    let count=0;
    const run=async()=>{count++;return {sources:[{}]}};
    await Promise.all(["sub","sub","dub"].map(audio=>playbackAttempt(server,[21,1,audio,"https://example.org"],false,run)));
    assert.equal(count,2,server);
  }
});

test("compact episodes omit duplicate aliases without mutating cached rows", async () => {
  const { compactEpisode } = await import("../core/og-routes.js");
  const row = Object.freeze({ep_num:1,number:1,title:"A",name:"A",img:"url",image:"url",
    desc:"abc",description:"abc",duration:24,runtime:24,is_filler:false,isFiller:false,views:42});
  assert.deepEqual(compactEpisode(row),{ep_num:1,name:"A",img:"url",desc:"abc",runtime:24,is_filler:false,views:42});
  assert.equal(compactEpisode({...row,title:"different"}).title,"different");
});
