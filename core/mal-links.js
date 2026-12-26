import { readFile } from "node:fs/promises";
import { encodeOgId } from "./og-id.js";
import { partnerLookup } from "./episode-sync.js";

let indexPromise;
async function loadIndex() {
  const rows = JSON.parse(await readFile(new URL("../data/anilist_dump.json", import.meta.url), "utf8"));
  const index = new Map();
  for (const { id, idMal } of rows) {
    if (!Number.isSafeInteger(idMal) || idMal <= 0 || !Number.isSafeInteger(id) || id <= 0) continue;
    // Never guess when the catalog contains conflicting mappings.
    index.set(idMal, index.has(idMal) && index.get(idMal) !== id ? null : id);
  }
  return index;
}

export async function resolveMalLinks(cards) {
  return (await resolveMalGroups(cards))[0];
}

export async function resolveMalGroups(...groups) {
  const cards = groups.flat();
  if (!cards.some(card => !card.anilist_id && card.mal_id)) return groups;
  indexPromise ??= loadIndex().catch(error => {
    console.warn("[catalog] MAL mapping unavailable", error.message);
    return new Map();
  });
  const index = await indexPromise;
  const missing = cards.filter(c => !c.anilist_id && !index.has(Number(c.mal_id))).map(c => c.mal_id);
  const remote = await partnerLookup("mal", missing);
  return groups.map(group => group.flatMap(card => {
    if (card.anilist_id || !card.mal_id) return [card];
    const aid = index.get(Number(card.mal_id)) || remote.get(Number(card.mal_id))?.anilistId;
    return aid ? [{ ...card, id: encodeOgId(aid), anilist_id: aid }] : [];
  }));
}
