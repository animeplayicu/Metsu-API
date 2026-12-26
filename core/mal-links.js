import { readFile } from "node:fs/promises";
import { encodeOgId } from "./og-id.js";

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
  if (!cards.some(card => !card.anilist_id && card.mal_id)) return cards;
  indexPromise ??= loadIndex().catch(error => {
    console.warn("[catalog] MAL mapping unavailable", error.message);
    return new Map();
  });
  const index = await indexPromise;
  return cards.flatMap(card => {
    if (card.anilist_id) return [card];
    const aid = index.get(Number(card.mal_id));
    return aid ? [{ ...card, id: encodeOgId(aid), anilist_id: aid }] : [];
  });
}
