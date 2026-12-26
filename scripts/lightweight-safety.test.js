import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, copyFile, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function sandbox(t, files) {
  const dir = await mkdtemp(join(tmpdir(),"metsu-test-"));
  t.after(async () => { await rm(dir,{recursive:true,force:true,maxRetries:3}); });
  await mkdir(join(dir,"core"));
  await writeFile(join(dir,"package.json"),'{"type":"module"}');
  for (const file of files) await copyFile(new URL("../core/"+file,import.meta.url),join(dir,"core",file));
  return dir;
}

test("failed migration preserves new views and merges the legacy count exactly once",async t=>{
  const dir=await sandbox(t,["views.js","atomic-json.js"]);
  const file=join(dir,"core","views.js");
  // In-memory SQLite avoids leaving an open database file on Windows.
  await writeFile(file,(await readFile(file,"utf8")).replace("new sqlite.DatabaseSync(DB_PATH)",'new sqlite.DatabaseSync(":memory:")'));
  const {handleEpisodeViews}=await import(pathToFileURL(file));
  let now=Date.now(), calls=0;
  t.mock.method(Date,"now",()=>now);
  t.mock.method(globalThis,"fetch",async()=> ++calls===1 ? new Response(null,{status:503}) : Response.json({total_hits:50}));
  const hit=()=>handleEpisodeViews(21,1,true);
  assert.equal((await hit()).count,1);
  assert.equal((await hit()).count,2);
  now+=31000;
  assert.equal((await hit()).count,53);
  assert.equal((await hit()).count,54);
  assert.equal(calls,2);
});

test("disk keys remain distinct, expired cache files are collected",async t=>{
  const dir=await sandbox(t,["smartcache.js"]);
  process.env.CACHE_ENABLED="true";
  process.env.DISK_CACHE_ENABLED="true";
  delete process.env.UPSTASH_REDIS_REST_URL;
  const url=pathToFileURL(join(dir,"core","smartcache.js"));
  const cache=await import(url);
  const location=join(dir,"core",".cache");
  await writeFile(join(location,"expired.json"),JSON.stringify({expiresAt:1,data:"old"}));
  cache.set("A+B","first",60000);
  cache.set("A B","second",60000);
  for(let n=0;n<40;n++) {
    await new Promise(r=>setTimeout(r,10));
    const names=await readdir(location);
    if(names.length===2&&!names.includes("expired.json")) break;
  }
  const fresh=await import(url.href+"?restart");
  assert.equal(fresh.get("A+B").data,"first");
  assert.equal(fresh.get("A B").data,"second");
  assert.equal((await readdir(location)).length,2);
});

test("rolling recent feed accepts audio corrections and releases obsolete revisions",async()=>{
  process.env.DISK_CACHE_ENABLED="false";
  const {publishRecent,revision,recentFor}=await import("../core/episode-store.js");
  const first={anilistId:1,epNum:1,sub:true,dub:true,airedAt:1};
  publishRecent([first]);
  const version=revision(1);
  publishRecent([{...first,dub:false}]);
  assert.equal(recentFor(1)[0].dub,false);
  assert.notEqual(revision(1),version);
  publishRecent(Array.from({length:2500},(_,i)=>({...first,anilistId:i+2,airedAt:2})));
  assert.equal(revision(1),0);
});

test("atomic JSON writes preserve the last queued snapshot",async t=>{
  const {queueJson,replaceJson}=await import("../core/atomic-json.js");
  const dir=await sandbox(t,[]);
  const path=join(dir,"core","test.json");
  replaceJson(path,"{}");
  await Promise.all([queueJson(path,"[1]"),queueJson(path,"[2]")]);
  assert.equal(await readFile(path,"utf8"),"[2]");
  assert.deepEqual(await readdir(join(dir,"core")),["test.json"]);
});
test("Meg aliases ignore long cached watch responses and return no-store",async t=>{
  const {default:aniyan}=await import("../providers/aniyan.js");
  const {handleOgRoutes}=await import("../core/og-routes.js");
  const {set}=await import("../core/smartcache.js");
  set("og:oppai:v2:21:1:sub:meg",{server:"meg",sources:[{url:"old"}]},60000);
  const mock=t.mock.method(aniyan,"fetch",async()=>Response.json({stream_url:"https://example.org/fresh.m3u8"}));
  for (const key of ["meg","aniyan"]) {
    const url=new URL("http://localhost/oppai/21/1?server="+key);
    const r=await handleOgRoutes(new Request(url),{},url.pathname,url);
    assert.equal(r.headers.get("cache-control"),"no-store");
    assert.match((await r.json()).sources[0].url,/fresh/);
  }
  assert.equal(mock.mock.callCount(),2);
});
test("recent history loads only when scrolling beyond cached items",async t=>{
  const {recentPage,moreRecent}=await import("../core/episode-sync.js?history");
  const {recentRows}=await import("../core/episode-store.js");
  recentRows().length=0;
  let history=0;
  t.mock.method(globalThis,"fetch",async url=>{
    if (!url.includes("/recent?")) return Response.json({});
    const page=Number(new URL(url).searchParams.get("page"));
    if (page>1) history++;
    const data=Array.from({length:100},(_,i)=>({anilistId:21,episode:400-page*100-i,addedAt:new Date(Date.now()-page*100000-i).toISOString(),sub:true}));
    return Response.json({data,hasMore:page<3});
  });
  assert.equal((await recentPage(12)).length,100);
  assert.equal(history,0);
  const [near,far]=await Promise.all([recentPage(100),recentPage(200)]);
  assert.ok(near.length>=200);
  assert.equal(far.length,300);
  assert.equal(history,2);
  assert.equal(moreRecent(),false);
});
