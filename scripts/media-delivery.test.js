import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { serveRequest, sendBody } from "../core/media-delivery.js";

const req = (signal, headers) => new Request("https://example.org/proxy?url=https%3A%2F%2Fmedia.example.org%2F1.ts", { signal, headers });
const media = () => new Response("abc", {headers: {"content-type":"video/mp2t","content-length":"3"}});
test("concurrent segments share one read and later calls refresh",async()=>{
  let count=0;
  const run=()=>{ count++; return media(); };
  const jobs=Array.from({length:8},()=>serveRequest(req(),run).then(r=>r.text()));
  assert.deepEqual(await Promise.all(jobs), Array(8).fill("abc"));
  assert.equal(count,1);
  await serveRequest(req(),run);
  assert.equal(count,2);
});
test("range, cookies and different origins stay isolated",async()=>{
  let count=0;
  const run=()=>{count++;return media()};
  await Promise.all([{range:"bytes=0-1"},{range:"bytes=0-1"},{cookie:"a=b"},{cookie:"a=b"},{origin:"https://a.com"},{origin:"https://b.com"}].map(h=>serveRequest(req(undefined,h),run)));
  assert.equal(count,6);
});
test("disconnect only cancels upstream after last subscriber leaves",async()=>{
  const a=new AbortController(), b=new AbortController();
  let upstream;
  const run=r=>new Promise((_,reject)=>{
    upstream=r.signal;
    upstream.addEventListener("abort",()=>reject(upstream.reason));
  });
  const one=serveRequest(req(a.signal),run),two=serveRequest(req(b.signal),run);
  await Promise.resolve();
  a.abort();
  await assert.rejects(one,{name:"AbortError"});
  assert.equal(upstream.aborted,false);
  b.abort();
  await assert.rejects(two,{name:"AbortError"});
  assert.equal(upstream.aborted,true);
});
test("blocked writable terminates on disconnect",{timeout:2000},async()=>{
  const ac=new AbortController();
  const sink = new Writable({highWaterMark:1,write(){setImmediate(()=>ac.abort())}});
  await assert.rejects(sendBody(media().body,sink,ac.signal),{name:"AbortError"});
  assert.ok(sink.destroyed);
});

test("private media never shares a body or makes a redundant initial fetch", async () => {
  let count = 0;
  const run = () => {
    const r = media();
    r.headers.set("cache-control", "private");
    count++;
    return r;
  };
  const bodies = await Promise.all(Array.from({length:4}, () => serveRequest(req(),run).then(r=>r.text())));
  assert.deepEqual(bodies,Array(4).fill("abc"));
  assert.equal(count,4);
});
