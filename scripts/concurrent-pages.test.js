import test from "node:test";
import assert from "node:assert/strict";
import { combinedSearch } from "../core/combined-search.js";
import { getAudioAvailability } from "../core/og-episodes.js";
import { handleOgRoutes } from "../core/og-routes.js";
import { saveCard } from "../core/episode-store.js";
import ree from "../providers/reanime.js";
import pam from "../providers/anipm.js";

async function watch(id,server,audio="sub") {
  const url=new URL(`https://localhost/oppai/${id}/1?server=${server}&audio=${audio}`);
  const response=await handleOgRoutes(new Request(url),{},url.pathname,url);
  assert.equal(response.headers.get("cache-control"),"no-store");
  return response.json();
}

test("auto labels the actual fallback and explicit Ree never returns PAM", async t=>{
  const id=999072;
  saveCard({anilist_id:id,img:"poster",status:"RELEASING"});
  t.mock.method(globalThis,"fetch",async()=>Response.json({}));
  t.mock.method(ree,"fetch",async()=>Response.json({error:"unavailable"},{status:502}));
  const backup=t.mock.method(pam,"fetch",async()=>Response.json({stream_url:"https://example.org/pam.m3u8"}));
  assert.equal((await watch(id,"auto")).server,"pam");
  assert.deepEqual((await watch(id,"ree")).sources,[]);
  assert.equal(backup.mock.callCount(),1);
});

test("Cloud never chooses an explicitly dubbed server for SUB",async t=>{
  t.mock.method(globalThis,"fetch",async()=>Response.json({success:true,servers:[
    {dataType:"dub",dataLink:"https://example.org/dub"}
  ]}));
  assert.deepEqual((await watch(999073,"cloud")).sources,[]);
});

test("a failing search batch does not let a deep caller discard a shallower page", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({}, {status:503}));
  const vars = {search:"Concurrent test",sort:["SEARCH_MATCH"],perPage:10};
  const primary = async ({page}) => page === 1 ? {Page:{
    media:Array.from({length:15},(_,i)=>({id:i+1,title:{english:"Test "+i}})),
    pageInfo:{hasNextPage:true}
  }} : null;
  await combinedSearch({...vars,page:1},primary);
  const [deep,near] = await Promise.all([3,2].map(page=>combinedSearch({...vars,page},primary)));
  assert.equal(deep,null);
  assert.deepEqual(near.Page.media.map(m=>m.id),[11,12,13,14,15]);
  assert.equal(near.Page.partial,true);
});

test("audio requests share series metadata but keep episode availability separate", async t => {
  const id=999071;
  let count=0;
  t.mock.method(globalThis,"fetch",async url=>{
    if (String(url).includes("/series/")) return Response.json({data:{anilistId:id,title:"Demo",status:"Finished"}});
    if (String(url).includes("/api/anime/ani/")) {
      count++;
      return Response.json({episodes:[{number:1,sub:true},{number:2,sub:true,dub:true}]});
    }
    return Response.json({});
  });
  const rows=await Promise.all([1,2,1].map(ep=>getAudioAvailability(id,ep,{})));
  assert.equal(count,1);
  assert.deepEqual(rows.map(row=>row.dub),[false,true,false]);
});
