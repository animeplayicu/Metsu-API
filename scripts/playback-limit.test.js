import test from "node:test";
import assert from "node:assert/strict";
import {createPlaybackLimit} from "../core/playback-limit.js";
const request = (path,headers={},method="GET") => new Request("https://api.example"+path,{headers,method});
const paths = ["/watch/reanime/21/sub/reanime-1","/stream/reanime/21/sub/1","/v2/api/anime/oppai/21/1","/api/watch?id=21","/oppai/21/1","/api/anime/21/watch/1"];
const env = {PLAYBACK_RATE_MODE:"enforce"};
const peer = "192.0.2.1";
test("shared rolling quota and cooldown exclude other endpoints",()=>{
  let time=0;
  const limiter=createPlaybackLimit(env,()=>time);
  for(let i=0;i<30;i++) assert.equal(limiter.check(request(paths[i%6]),peer),undefined);
  for(const p of ["/proxy","/health","/v2/api/anime/servers/21/1","/api/anime/search","/download/aniyan/1"]) assert.equal(limiter.check(request(p),peer),undefined);
  assert.equal(limiter.check(request(paths[0],{},"OPTIONS"),peer),undefined);
  const r=limiter.check(request(paths[0],{"CF-Connecting-IP":"192.0.2.5"}),peer);
  assert.equal(r.status,429);
  assert.equal(r.headers.get("cache-control"),"no-store");
  assert.equal(r.headers.get("retry-after"),"60");
  assert.equal(limiter.check(request(paths[0]),"192.0.2.2"),undefined);
  time=59000;
  assert.equal(limiter.check(request(paths[0]),peer).headers.get("retry-after"),"1");
  time=60000;
  assert.equal(limiter.check(request(paths[0]),peer),undefined);
});
test("monitor never blocks and counts would-be denials",()=>{
  const l=createPlaybackLimit();
  for(let i=0;i<31;i++) assert.equal(l.check(request(paths[0]),peer),undefined);
  assert.deepEqual(l.report(),{direct:31,wouldBlock:1});
  assert.deepEqual(l.report(),{});
});
test("trusted proxy and Cloudflare isolate visitors, unknown proxy stays unresolved",()=>{
  const l=createPlaybackLimit({...env,PLAYBACK_TRUSTED_PROXIES:"172.18.0.2"});
  const run=(ip,proxy="::ffff:172.18.0.2")=>l.check(request(paths[0],{"X-Forwarded-For":"192.0.2.8, 104.16.1.1","CF-Connecting-IP":ip}),proxy);
  for(let i=0;i<30;i++) run(peer);
  assert.equal(run(peer).status,429);
  assert.equal(run("192.0.2.2"),undefined);
  assert.equal(run(peer,"172.18.0.9"),undefined);
  assert.deepEqual(l.report(),{cloudflare:32,blocked:1,unresolved:1});
});
