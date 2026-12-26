import test from "node:test";
import assert from "node:assert/strict";
Object.assign(process.env, {
  CACHE_ENABLED:"true", DISK_CACHE_ENABLED:"false", CACHE_MAX_MEMORY_MB:"1",
  CACHE_MAX_ENTRIES:"2", UPSTASH_REDIS_REST_URL:"", UPSTASH_REDIS_REST_TOKEN:""
});
const {set, get, del, setAsync, getAsync, delByPrefix, memoryCacheStats:stats} =
  await import("../core/smartcache.js?bounded");

test("read promotes LRU and deletion accounts for replacements", async () => {
  set("a",1,60000);
  set("b",2,60000);
  assert.equal((await getAsync("a")).data,1);
  await setAsync("c",3,60000);
  assert.equal(get("b"),null);
  assert.equal(get("a").data,1);
  set("a","replacement",60000);
  del("a");
  delByPrefix("c");
  assert.equal(stats().usedBytes,0);
});

test("byte budget evicts before count limit and skips oversized replacements",()=>{
  const value="x".repeat(300000);
  set("a",value,60000);
  set("b",value,60000);
  assert.equal(get("a"),null);
  assert.equal(stats().entries,1);
  assert.ok(stats().usedBytes <= 1048576);
  set("b",value.repeat(2),60000);
  assert.equal(get("b"),null);
  assert.equal(stats().usedBytes,0);
});

test("expired entries release space and never return as hits",t=>{
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  set("a",1,20);
  set("b",2,50);
  now+=21;
  assert.equal(get("a"),null);
  assert.equal(stats().entries,1);
  now+=61000;
  get("other");
  assert.equal(stats().usedBytes,0);
});

test("disabled cache skips storage",async()=>{
  process.env.CACHE_ENABLED="false";
  const off=await import("../core/smartcache.js?disabled");
  off.set("a",1,10000);
  assert.equal(off.get("a"),null);
  assert.equal(off.memoryCacheStats().entries,0);
});

test("RAM cache defaults on with bounded storage and no disk configuration", async () => {
  delete process.env.CACHE_ENABLED;
  delete process.env.CACHE_MAX_MEMORY_MB;
  delete process.env.CACHE_MAX_ENTRIES;
  delete process.env.DISK_CACHE_ENABLED;
  const cache = await import("../core/smartcache.js?default-on");
  assert.equal(cache._CACHE_ENABLED, true);
  cache.set("enabled", 1, 60000);
  assert.equal(cache.get("enabled").data, 1);
  assert.equal(cache.memoryCacheStats().maxEntries, 800);
  assert.equal(cache.memoryCacheStats().maxBytes, 128 * 1024 * 1024);
});
