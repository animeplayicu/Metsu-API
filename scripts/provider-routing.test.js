import test from "node:test";
import assert from "node:assert/strict";
process.env.CACHE_ENABLED = "false";
const { handleOgRoutes, serverStatus } = await import("../core/og-routes.js");
const { compatibleShow, default: bee } = await import("../providers/anikoto.js");
const { default: meg } = await import("../providers/aniyan.js");
const { default: ree } = await import("../providers/reanime.js");
const { default: kite } = await import("../providers/flicx.js");
const { providerGet, failureSummary } = await import("../core/provider-request.js");
const providers = {bee,meg,ree,kite};

async function watch(id, audio, key) {
  const u = new URL("http://localhost/v2/api/anime/oppai/"+id+"/1?server="+key+"&source_type="+audio);
  const r = await handleOgRoutes(new Request(u), {}, u.pathname, u);
  assert.equal(r.status,200);
  return r.json();
}

test("legacy TV/movie conflict is rejected even when the MAL IDs match",()=>{
  const row={type:"Movie",mal_id:21,anilist_id:21,slug:"one-piece-movie"};
  assert.equal(compatibleShow(row,{id:21,idMal:21,format:"TV"}),false);
  assert.equal(compatibleShow(row,null,{slug:"one-piece",episodes:{2:{}}}),false);
  assert.equal(compatibleShow(row,{id:21,idMal:21,format:"MOVIE"}),true);
  assert.equal(compatibleShow(row,{id:21,idMal:22}),false);
});

test("unconfirmed status falls back without replacing a confirmed status",async()=>{
  const backup=async()=>({status:"FINISHED"});
  assert.equal(await serverStatus(16498,async()=>({_statusConfirmed:false,status:"RELEASING"}),backup),"FINISHED");
  assert.equal(await serverStatus(16498,async()=>{throw Error("offline")},backup),"FINISHED");
  assert.equal(await serverStatus(21,async()=>({status:"RELEASING"}),backup),"RELEASING");
});

test("five title IDs preserve SUB/DUB across the four provider adapters",async t=>{
  for(const [name,handler] of Object.entries(providers)){
    t.mock.method(handler,"fetch",async req=>{
      const parts=new URL(req.url).pathname.split("/");
      return Response.json({stream_url:"https://example.org/"+name+"/"+parts.slice(-3,-1).join("/")+"/1.m3u8"});
    });
    for(const id of [21,20,269,16498,101922]) for(const audio of ["sub","dub"]){
      const d=await watch(id,audio,name);
      assert.equal(d.server,name);
      assert.equal(d.sources[0].url,"https://example.org/"+name+"/"+id+"/"+audio+"/1.m3u8");
    }
  }
});

test("failure logs retain status and stage without leaking URL or credentials",async t=>{
  const logs=[];
  t.mock.method(console,"warn",(...args)=>logs.push(args.join(" ")));
  for(const [key,status,message] of [["bee",403,"HTTP 403"],["meg",404,"No verified mapping"],["ree",502,"no validated HLS"],["kite",0,"timeout"]]){
    t.mock.method(providers[key],"fetch",async()=>{
      if(!status)throw new DOMException("hidden","TimeoutError");
      return Response.json({error:message+" https://test/?token=hidden"},{status});
    });
    assert.deepEqual((await watch(21,"sub",key)).sources,[]);
  }
  assert.doesNotMatch(logs.join(" "),/hidden|https:/);
  const entries=logs.map(s=>JSON.parse(s.slice(s.indexOf("{"))));
  assert.deepEqual(entries.map(x=>x.stage),["upstream","mapping","validation","timeout"]);
  assert.deepEqual(entries.map(x=>x.status),[403,404,502,undefined]);
  assert.equal(failureSummary(new AggregateError([Error("HLS HTTP 404: https://test/hidden")])),"playlist HTTP 404");
});

test("transient GET retries once, HTTP errors and cancellation never retry",async t=>{
  const signal=AbortSignal.timeout(1000);
  let count=0;
  t.mock.method(globalThis,"fetch",async()=>{
    if(!count++)throw Object.assign(Error("reset"),{code:"ECONNRESET"});
    return new Response(null,{status:403});
  });
  assert.equal((await providerGet("https://example.org",{signal})).status,403);
  await assert.rejects(providerGet("https://example.org",{signal:AbortSignal.abort()}));
  assert.equal(count,2);
});

test("Kite separates invalid JSON, schema, unsafe URL and missing HLS",async t=>{
  const payloads=["{","{}",JSON.stringify({sources:[{kind:"hls",src:"file:///tmp"}]}),JSON.stringify({sources:[]})];
  t.mock.method(globalThis,"fetch",async()=>new Response(payloads.shift()));
  for(const status of [502,502,502,404]){
    const r=await kite.fetch(new Request("http://localhost/watch/flicx/21/sub/1"));
    assert.equal(r.status,status);
  }
});

test("Kite stream returns a signed relative proxy redirect in Node",async t=>{
  t.mock.method(globalThis,"fetch",async()=>Response.json({sources:[{kind:"hls",src:"https://example.org/a.m3u8"}]}));
  const res=await kite.fetch(new Request("http://localhost/stream/flicx/21/sub/1"),{PROXY_SECRET:"test-only"});
  assert.equal(res.status,302);
  assert.equal(res.headers.get("cache-control"),"no-store");
  const location=new URL(res.headers.get("location"),"http://localhost");
  assert.equal(location.pathname,"/proxy");
  assert.equal(location.searchParams.get("url"),"https://example.org/a.m3u8");
  assert.ok(location.searchParams.get("sig"));
});
