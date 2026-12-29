import test from "node:test";
import assert from "node:assert/strict";
import proxy, { mediaCachePolicy } from "../proxy/_worker.js";

const now = 1800000000000;
function policy(control, path="a.ts", age=0) {
  return mediaCachePolicy(604800, new Response(null,{headers:{"cache-control":control,age:String(age)}}),
    ["https://media.example/"+path],now,86400,true);
}
test("shared lifetime overrides browser max-age, subtracts Age and never overrides private",()=>{
  assert.equal(policy("max-age=0, s-maxage=3600","a.ts",10),"public, max-age=0, s-maxage=3590");
  assert.equal(policy("max-age=10, s-maxage=0"),"no-store");
  assert.equal(policy("private, s-maxage=7200"),"no-store");
  assert.equal(policy("max-age=60, s-maxage=120","a.ts",70),"public, max-age=0, s-maxage=50");
});
test("opaque tokens require known expiry and long caching requires explicit public immutable version",()=>{
  assert.equal(policy("public","a.ts?token=x"),"no-store");
  assert.equal(policy("public","a.ts?token=x&exp=1800000035"),"public, max-age=30, s-maxage=30");
  assert.match(policy("public,immutable,max-age=31536000","clip.abcdef1234567890.ts"),/s-maxage=31536000/);
  assert.match(policy("public,immutable,max-age=31536000","clip.ts"),/s-maxage=604800/);
});
test("binary TS and fake TS get different cache policies",async t=>{
  const bytes=new Uint8Array(188*5);
  for(let i=0;i<bytes.length;i+=188) bytes[i]=71;
  t.mock.method(globalThis,"fetch",async()=>new Response(bytes,{headers:{"content-type":"application/octet-stream"}}));
  const run=()=>proxy.fetch(new Request("http://localhost:3000/proxy?url=https%3A%2F%2Fmedia.example%2Ftest.ts",{headers:{Origin:"http://localhost:3000"}}),{});
  const r=await run();
  assert.match(r.headers.get("cache-control"),/s-maxage=604800/);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()),bytes);
  bytes.fill(0,1);
  assert.equal((await run()).headers.get("cache-control"),"no-store");
});

test("Pam diagnostics stay internal and distinguish restricted from eligible TS",async t=>{
  const {proxyDiagnostic}=await import("../proxy/_worker.js");
  const data=new Uint8Array(564);
  data[0]=data[188]=data[376]=71;
  let control="public, max-age=0, s-maxage=3600";
  t.mock.method(globalThis,"fetch",async()=>new Response(data,{headers:{"content-type":"application/octet-stream","cache-control":control}}));
  const request=new Request("http://localhost:3000/proxy?url=https%3A%2F%2Fmedia.settlar.io%2Fsecret-path%2Fa.ts",{headers:{Origin:"http://localhost:3000"}});
  const first=await proxy.fetch(request,{});
  assert.deepEqual(proxyDiagnostic(first),{provider:"pam",reason:"eligible"});
  assert.equal(first.headers.get("cloudflare-cdn-cache-control"),"public, max-age=0, s-maxage=3600");
  assert.doesNotMatch(JSON.stringify([...first.headers]),/secret-path|eligible/);
  control="private";
  const second=await proxy.fetch(request,{});
  assert.deepEqual(proxyDiagnostic(second),{provider:"pam",reason:"upstream-restricted-private"});
  assert.equal(second.headers.get("cache-control"),"no-store");
});

test("fragment headers, misleading MIME and upstream restrictions", async t => {
  let bytes = Uint8Array.of(0,0,0,16,115,116,121,112,109,115,100,104,0,0,0,0);
  let control = "public, max-age=600";
  t.mock.method(globalThis, "fetch", async () => new Response(bytes, {
    headers: {"content-type":"application/octet-stream","cache-control":control}
  }));
  const run = () => proxy.fetch(new Request("http://localhost:3000/proxy?url=https%3A%2F%2Fmedia.example%2Fa.m4s", {
    headers: {Origin:"http://localhost:3000"}
  }), {});
  const {proxyDiagnostic} = await import("../proxy/_worker.js");
  assert.match((await run()).headers.get("cache-control"), /s-maxage=600$/);
  for (const directive of ["no-cache","private","no-store"]) {
    control = "public, " + directive;
    const r = await run();
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(proxyDiagnostic(r).reason, "upstream-restricted-" + directive);
  }
  control = "public, max-age=600";
  bytes[3] = 99;
  assert.equal((await run()).headers.get("cache-control"), "no-store");
  bytes = new TextEncoder().encode("Gateway error");
  assert.equal((await run()).headers.get("cache-control"), "no-store");
});
