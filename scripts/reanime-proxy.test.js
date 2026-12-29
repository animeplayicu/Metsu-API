import assert from "node:assert/strict";
import test from "node:test";
import proxy, { signProxyUrl, isUpstreamError } from "../proxy/_worker.js";
import { createStreamCheck } from "../providers/reanime-check.js";

const env = { PROXY_SECRET: "fixture-secret" };
const origin = "http://localhost:3000";
const path = target => signProxyUrl("/proxy?url=" + encodeURIComponent(target), env.PROXY_SECRET);
const request = p => new Request(new URL(p, origin), { headers: { Origin: origin } });

// Keep the entire test process offline, including optional HTTP clients.
globalThis.caches = {};
for (const audio of ["sub", "dub"]) {
  test(audio + " fallback excludes the failed quality and preserves signed audio and video", async t => {
    const root = "https://quality.example/" + audio + "/";
    const master = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=NO,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="a"',
      "high.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,AUDIO="a"',
      "low.m3u8?token=x%2By"
    ].join("\n");
    const files = new Map([
      ["master.m3u8", master],
      ["high.m3u8", "#EXTM3U\n#EXTINF:5,\nhigh.ts"],
      ["low.m3u8?token=x%2By", "#EXTM3U\n#EXTINF:5,\nlow.ts"],
      ["low.ts", new Uint8Array(376)]
    ]);
    const visited = [];
    t.mock.method(globalThis, "fetch", async url => {
      const name = String(url).slice(root.length);
      visited.push(name);
      return files.has(name) ? new Response(files.get(name)) : new Response(null, { status: 404 });
    });
    let selected, quality;
    const link = await path(root + "master.m3u8") + "&pref_audio=" + audio;
    const check = createStreamCheck(() => link, req => proxy.fetch(req, env), undefined, (i, label) => {
      selected = i;
      quality = label;
    });
    assert.equal(await check({ url: root }), true);
    assert.equal(selected, 1);
    assert.equal(quality, "720p");
    assert.deepEqual(visited, ["master.m3u8", "high.m3u8", "high.ts", "low.m3u8?token=x%2By", "low.ts"]);
    const response = await proxy.fetch(request(link + "&ree_variant=" + selected), env);
    const body = await response.text();
    assert.match(body, /1280x720/);
    assert.doesNotMatch(body, /1920x1080|high\.m3u8/);
    assert.match(body, /#EXT-X-MEDIA:TYPE=AUDIO.*audio\.m3u8.*sig=/);
    const child = new URL(body.split("\n").at(-1));
    assert.equal(child.searchParams.get("url"), root + "low.m3u8?token=x%2By");
    assert.equal(child.searchParams.has("ree_variant"), false);
    assert.equal((await proxy.fetch(request(child), env)).status, 200);
    assert.equal((await proxy.fetch(request(link + "&ree_variant=99"), env)).status, 502);
  });
}
for (const audio of ["sub", "dub"]) {
  test("signed " + audio + " playlists preserve relative paths and segment queries", async t => {
    const root = "https://media.example/" + audio + "/";
    const visited = [];
    t.mock.method(globalThis, "fetch", async url => {
      visited.push(String(url));
      const text = visited.length === 1
        ? "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nq/variant.m3u8?quality=hd"
        : "#EXTM3U\n#EXTINF:5,\n../part.ts?sig=a%2Bb%3D&n=1&n=2";
      return visited.length < 3
        ? new Response(text, { headers: { "Content-Type": "application/vnd.apple.mpegurl" } })
        : new Response(new Uint8Array(376), { headers: { "Content-Type": "video/mp2t" } });
    });
    const probe = createStreamCheck(s => path(s.url), req => proxy.fetch(req, env));
    const valid = await probe({ url: root + "master.m3u8" });
    assert.deepEqual(visited, [root + "master.m3u8", root + "q/variant.m3u8?quality=hd",
      root + "part.ts?sig=a%2Bb%3D&n=1&n=2"]);
    assert.equal(valid, true);
  });
}

test("distinguishes a local signature denial from upstream 403 and 404", async t => {
  const u = "https://media.example/file.ts";
  const denied = await proxy.fetch(request("/proxy?url=" + encodeURIComponent(u)), env);
  assert.equal(denied.status, 403);
  assert.equal(isUpstreamError(denied), false);
  let status;
  t.mock.method(globalThis, "fetch", async () => new Response("error", { status }));
  for (status of [403, 404]) {
    const r = await proxy.fetch(request(await path(u)), env);
    assert.equal(r.status, status);
    assert.equal(isUpstreamError(r), true);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
});

test("relay transport URL never becomes a playlist base or cached redirect", async t => {
  const root = "https://cometcdn.example/media/list.m3u8";
  const relay = "https://relay.example/";
  const seen = [];
  const caches = globalThis.caches;
  // Initialize in worker mode even if this test is run in isolation.
  const warm = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await proxy.fetch(request(await path("https://media.example/fixture.ts")), env);
  warm.mock.restore();
  delete globalThis.caches;
  t.after(() => { globalThis.caches = caches; });
  t.mock.method(globalThis, "fetch", async url => {
    if (url === root) return new Response(null, { status: 503 });
    const transport = new URL(url);
    seen.push(transport.searchParams.get("url"));
    const r = new Response("#EXTM3U\n#EXTINF:6,\npart.ts?seq=2", {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" }
    });
    Object.defineProperty(r, "url", { value: transport.href });
    return r;
  });
  for (let i = 0; i < 3; i++) {
    const response = await proxy.fetch(request(await path(root)), { ...env, CF_PROXY_RELAY: relay });
    const segment = (await response.text()).trim().split("\n").at(-1);
    assert.equal(new URL(segment).searchParams.get("url"), "https://cometcdn.example/media/part.ts?seq=2");
  }
  assert.deepEqual(seen, [root, root, root]);
});

test("plain TS streams before upstream EOF and cancels on disconnect", {timeout:2000}, async t => {
  let cancelled = false;
  const source = new ReadableStream({
    start(c) { c.enqueue(Uint8Array.of(0x47,1,2)); },
    cancel() { cancelled = true; }
  });
  t.mock.method(globalThis,"fetch",async()=>new Response(source,{headers:{"Content-Type":"video/mp2t"}}));
  const r = await proxy.fetch(request(await path("https://media.example/stream.ts")),env);
  assert.equal(r.status,200);
  const reader=r.body.getReader();
  assert.deepEqual((await reader.read()).value,Uint8Array.of(0x47,1,2));
  await reader.cancel();
  assert.equal(cancelled,true);
});

test("plain TS preserves all chunks and origin cache restrictions",async t=>{
  const source = new ReadableStream({start(c){
    c.enqueue(Uint8Array.of(0x47,1));c.enqueue(Uint8Array.of(2,3));c.close();
  }});
  t.mock.method(globalThis,"fetch",async()=>new Response(source,{headers:{"Content-Type":"video/mp2t","Cache-Control":"private","Content-Length":"4"}}));
  const r=await proxy.fetch(request(await path("https://media.example/full.ts")),env);
  assert.equal(r.headers.get("cache-control"),"no-store");
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()),Uint8Array.of(0x47,1,2,3));
});

test("public master, VOD, live, signed child and segment cache policy",async t=>{
  let body, type;
  t.mock.method(globalThis,"fetch",async()=>new Response(body,{headers:{"Content-Type":type}}));
  const read=async (name,content,mime)=>{
    body=content;
    type=mime;
    const r=await proxy.fetch(request("/proxy?url="+encodeURIComponent("https://media.example/"+name)),{});
    assert.equal(r.status,200);
    await r.arrayBuffer();
    return r.headers.get("cdn-cache-control");
  };
  const playlist=text=>read("index.m3u8","#EXTM3U\n"+text,"application/vnd.apple.mpegurl");
  assert.match(await playlist("#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow.m3u8"),/s-maxage=300$/);
  assert.match(await playlist("#EXTINF:5,\na.ts\n#EXT-X-ENDLIST"),/s-maxage=3600$/);
  assert.equal(await playlist("#EXTINF:5,\na.ts"),"no-store");
  assert.equal(await playlist("#EXTINF:5,\na.ts?token=abc\n#EXT-X-ENDLIST"),"no-store");
  const ts = new Uint8Array(564);
  ts[0] = ts[188] = ts[376] = 0x47;
  assert.match(await read("a.ts",ts,"video/mp2t"),/s-maxage=604800$/);
  assert.equal(await read("a.ts",Uint8Array.of(0x47,1,2),"video/mp2t"),"no-store");
  assert.match(await read("a.vtt","WEBVTT\n\n","text/vtt"),/s-maxage=2592000$/);
});

test("signed playback JSON respects private responses", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({sources:[]},
    {headers:{"Cache-Control":"private"}}));
  const r = await proxy.fetch(request(await path("https://media.example/data.m3u8")),env);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
});
