import test from "node:test";
import assert from "node:assert/strict";

process.env.CACHE_ENABLED = "true";
process.env.DISK_CACHE_ENABLED = "false";
const {serverStatus, handleOgRoutes} = await import("../core/og-routes.js");
const {default: kite} = await import("../providers/flicx.js");

test("Kite starts both orders and resolves default before Cloud for sub and dub", async t => {
  const calls = [];
  t.mock.method(kite, "fetch", async request => {
    calls.push(new URL(request.url).pathname);
    return Response.json({streams:[{type:"hls",url:"https://media.example/test.m3u8"}]});
  });
  const get = path => {
    const url = new URL("/v2/api/anime/" + path, "https://api.example");
    return handleOgRoutes(new Request(url), {}, url.pathname, url).then(r => r.json());
  };
  for (const [id,status] of [[16498,"FINISHED"],[21,"RELEASING"]]) {
    await serverStatus(id, async () => ({status}));
    const list = await get("servers/"+id+"/1");
    assert.equal(list[0].id,"kite");
    assert.deepEqual(list.filter(s=>s.default).map(s=>s.id),["kite"]);
    assert.equal(list.at(-1).id,"cloud");
    for (const [mode,audio] of [["default","sub"],["auto","dub"]]) {
      const data = await get("oppai/"+id+"/1?server="+mode+"&source_type="+audio);
      assert.equal(data.server,"kite");
      assert.ok(calls.at(-1).includes("/"+audio+"/"));
    }
  }
});
