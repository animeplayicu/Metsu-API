import test from "node:test";
import assert from "node:assert/strict";
import { playbackAttempt, limited, observeLimit } from "../core/playback-health.js";

test("automatic cooldown is scoped, manual success resets it and duplicate requests share one failure", async t => {
  t.mock.method(console, "warn", () => {});
  let calls = 0;
  const fail = () => { calls++; throw Object.assign(Error("denied"), { upstream: 403 }); };
  const ok = () => ({ sources: [{}] });
  const run = (auto=true, fn=fail, audio="sub") => playbackAttempt("bee",[21,1,audio],auto,fn);
  const first = run();
  assert.equal(first,run());
  await assert.rejects(first);
  assert.equal(calls,1);
  await assert.rejects(run());
  assert.equal(run(),null);
  assert.ok(await run(true,ok,"dub"));
  assert.ok(await run(false,ok));
  assert.ok(await run(true,ok));
});

test("cooldown releases after two minutes and 404 never pauses other attempts", async t => {
  t.mock.method(console,"warn",()=>{});
  let now=100;
  t.mock.method(Date,"now",()=>now);
  const run = status => playbackAttempt("meg",[21,1,"sub"],true,()=>{throw Object.assign(Error(),{status});});
  for(const status of [404,404,502,502]) await assert.rejects(run(status));
  assert.equal(run(502), null);
  now+=120001;
  await assert.rejects(run(502));
});

test("host limit respects delay seconds and HTTP dates, ignores a single 403", t => {
  let now=Date.UTC(2026,0,1);
  t.mock.method(Date,"now",()=>now);
  const record=(status,value)=>observeLimit("a",new Response(null,{status,headers:{"Retry-After":value}}));
  record(403,"300");
  assert.equal(limited("a"),false);
  record(429,"10");
  assert.equal(limited("a"),true);
  assert.equal(limited("b"),false);
  now+=10000;
  assert.equal(limited("a"),false);
  record(429,new Date(now+30000).toUTCString());
  now+=29999;
  assert.equal(limited("a"),true);
  now++;
  assert.equal(limited("a"),false);
});
