import test from "node:test";
import assert from "node:assert/strict";
process.env.CACHE_ENABLED = "true";
process.env.DISK_CACHE_ENABLED = "false";
delete process.env.UPSTASH_REDIS_REST_URL;
const { handleOgRoutes } = await import("../core/og-routes.js");
const { mergeSearch } = await import("../core/combined-search.js");
const { canSearchAniPM } = await import("../core/anipm-search.js");
async function search(q) {
  const u = new URL("http://localhost/v2/api/anime/search?limit=2&query="+q);
  const r = await handleOgRoutes(new Request(u),{},u.pathname,u);
  return {status:r.status,cache:r.headers.get("cache-control"),...await r.json()};
}
function empty(url) {
  if(url.includes("anilist")) return Response.json({data:{Page:{media:[]}}});
  if(url.includes("ani.pm")) return Response.json({data:[],page:1,limit:50,total:0});
  return Response.json({offset:0,total:0,results:[]});
}
test("valid empty search caches at most one minute", async t=>{
  const f=t.mock.method(globalThis,"fetch",async url=>empty(url));
  const a=await search("nothing");
  assert.deepEqual(a.results,[]);
  assert.match(a.cache,/s-maxage=60,/);
  assert.equal(f.mock.callCount(),2);
});
test("advanced filters and browse stay on AniList",()=>{
  const vars={search:"Demo",sort:["POPULARITY_DESC"]};
  assert.ok(!canSearchAniPM({...vars,genre_in:["Drama"]}));
  assert.ok(!canSearchAniPM({...vars,search:""}));
  assert.ok(!canSearchAniPM({...vars,sort:["SCORE_DESC"]}));
});
test("secondary MAL match only when unambiguous, distinct seasons kept",()=>{
  const a={id:1,idMal:3,title:{english:"Show"}};
  const b={id:2,idMal:4,title:{english:"Show"}};
  const merged=mergeSearch([[a,b],[{idMal:3,title:{native:"native"}}]],"Show");
  assert.equal(merged.length,2);
  assert.equal(merged[0].title.native,"native");
});
test("healthy AniPM and ReAnime retain 30 minute title cache without calling AniList", async t=>{
  let alCalls=0;
  t.mock.method(globalThis,"fetch",async url=>{
    if(url.includes("anilist")){alCalls++;return empty(url);}
    if(url.includes("ani.pm")) return Response.json({data:[{anilistId:21,malId:21,title:"One Piece",adult:false,status:"Releasing"}],page:1,limit:50,total:1});
    return empty(url);
  });
  assert.match((await search("OnePiece")).cache,/s-maxage=1800,/);
  assert.equal(alCalls,0);
});
test("combines AniPM and ReAnime, deduplicates before slicing",async t=>{
  const calls=[];
  t.mock.method(globalThis,"fetch",async url=>{
    calls.push(url);
    if(url.includes("anilist")) throw Error("should not call anilist");
    const row={anilistId:101922,malId:38000,title:"Demo",adult:false,status:"Finished Airing"};
    if(url.includes("ani.pm"))return Response.json({data:[row,row,{...row,adult:true,anilistId:21}],page:1,limit:50,total:3});
    return Response.json({offset:0,total:4,results:[101922,20,25,27].map(id=>({
      anilist_id:id,title:{english:"Demo "+id},cover_image:{large:"poster"},rating:id===27?"Rx":"PG-13"}))});
  });
  const [a,b]=await Promise.all([search("Demo"),search("Demo&page=2")]);
  assert.equal(a.results[0].anilist_id,101922);
  assert.equal(a.results[0].mal_id,38000);
  assert.equal(a.results[0].img,"poster");
  assert.equal(a.results[0].status,"FINISHED");
  assert.equal(a.total,3);
  assert.equal(b.results[0].anilist_id,25);
  assert.equal(b.has_next_page,false);
  assert.match(a.cache,/s-maxage=1800,/);
  assert.equal(calls.length,2);
});
test("AniList fallback when both AniPM and ReAnime fail, and all-source outage",async t=>{
  let calls=0;
  let failAl=false;
  t.mock.method(globalThis,"fetch",async url=>{
    if(url.includes("anilist")){calls++;return failAl?new Response(null,{status:429}):Response.json({data:{Page:{media:[{id:21,title:{english:"One Piece"}}]}}});}
    if(url.includes("outage")||url.includes("fallback"))return new Response(null,{status:502});
    return empty(url);
  });
  assert.equal((await search("retry")).status,200);
  assert.equal(calls,0);
  const fb=await search("fallback");
  assert.equal(fb.status,200);
  assert.match(fb.cache,/s-maxage=300,/);
  assert.equal(calls,1);
  failAl=true;
  const bad=await search("outage");
  assert.equal(bad.status,503);
  assert.equal(bad.cache,"no-store");
});