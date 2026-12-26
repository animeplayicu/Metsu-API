import test from "node:test";
import assert from "node:assert/strict";
import { resolveMalLinks } from "../core/mal-links.js";
import { decodeOgId } from "../core/og-id.js";

test("Nia Liston fallback recommendations route to AniList titles", async () => {
  const ids = [59846, 50481, 53516, 48316, 60810, 42072];
  const cards = await resolveMalLinks(ids.map(mal_id => ({ mal_id, id: String(mal_id) })));
  assert.deepEqual(cards.map(c => c.mal_id), ids);
  assert.deepEqual(cards.map(c => c.anilist_id), [181447, 142193, 156415, 130298, 186333, 119056]);
  for (const card of cards) assert.equal(decodeOgId(card.id), card.anilist_id);
});

test("unknown MAL links are omitted and existing AniList links survive", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }));
  const known = { anilist_id: 21, id: "existing" };
  assert.deepEqual(await resolveMalLinks([{ mal_id: 999999999 }, known]), [known]);
});
