import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const original = process.cwd();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aniyan-tests-"));
process.chdir(dir);
const { mapShow, catalog } = await import("../core/aniyan-catalog.js");
const { updateCatalog, readCatalog } = await import("../core/anikoto-store.js");
const { default: provider, getEpisodes } = await import("../providers/aniyan.js");
process.chdir(original);
test.after(() => {
  fs.unlinkSync(path.join(dir, "data/anikoto_database.json"));
  fs.rmdirSync(path.join(dir, "data"));
  fs.rmdirSync(dir);
});

const show = { ani_id: 100, mal_id: 200, type: "TV", slug: "example", title: "Example",
  chapters: [{ id: 111, chapter_number: "1", s_id: 222, is_sub: 1, is_dub: 0, mal_id: 200 },
    { id: 112, chapter_number: "2", s_id: 223, is_sub: 1, mal_id: 201 }] };

test("checks AniList, MAL, format and per-episode identity", () => {
  assert.equal(mapShow(show, 101, 200), null);
  assert.equal(mapShow(show, 100, 201), null);
  assert.equal(mapShow({ ...show, type: "Movie" }, 100, 200, "TV"), null);
  assert.equal(mapShow({ ...show, ani_id: null }, 100, 200), null);
  const row = mapShow({ ...show, ani_id: null }, 100, 200, "TV");
  assert.equal(row.episodes[1].s_id, 222);
  assert.equal(row.episodes[2], undefined);
});

test("replaces a wrong slug through search, shares requests, preserves legacy records", async t => {
  await updateCatalog(db => ({ ...db, by_anilist: { 100: { slug: "wrong", mal_id: 200 } } }));
  const media = { idMal: 200, format: "TV", title: { english: "Example" } };
  const mock = t.mock.method(globalThis, "fetch", async url => {
    const item = url.includes("wrong") ? { ...show, ani_id: 101 } : show;
    return Response.json({ anime: [item] });
  });
  const [a, b] = await Promise.all([catalog(100, { media }), catalog(100, { media })]);
  assert.equal(a.slug, "example");
  assert.deepEqual(a, b);
  assert.equal(readCatalog().by_anilist[100].slug, "wrong");
  const result = await getEpisodes(100);
  assert.equal(result.episodes.sub[0].id, "watch/aniyan/100/sub/aniyan-1");
  assert.equal(result.episodes.dub.length, 0);
  const missing = await provider.fetch(new Request("http://localhost/watch/aniyan/100/dub/aniyan-1"));
  assert.equal(missing.status, 404);
  assert.equal(mock.mock.callCount(), 3);
});

test("parallel catalog writes retain verified IDs on disk", async () => {
  await Promise.all(["a", "b"].map(k => updateCatalog(db => ({ ...db, [k]: true }))));
  const db = JSON.parse(fs.readFileSync(path.join(dir, "data/anikoto_database.json")));
  assert.ok(db.a && db.b);
  assert.equal(db.aniyan[100].episodes[1].s_id, 222);
  assert.equal(db.aniyan[100].episodes[1].stream_url, undefined);
});

test("selects a verified later season without changing the original entries", async t => {
  const target = { ...show, ani_id: 401, slug: "later" };
  const media = { idMal: 200, format: "TV", title: { english: "Later" } };
  t.mock.method(globalThis, "fetch", async () => Response.json({ anime: [show,target] }));
  const result = await catalog(401,{media});
  assert.equal(result.slug,"later");
  assert.equal(result.anilist_id,401);
});
