import { providerGet } from "./provider-request.js";
import { getMedia } from "./anilist.js";
import { readCatalog, updateCatalog } from "./anikoto-store.js";
import { getWreqFetch, fetchViaWarp, fetchViaCfRelay } from "../proxy/_worker.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

const loading = new Map();
const checked = new Map();
export const failure = (status, message) => Object.assign(new Error(message), { status });

export async function aniyanData(path) {
  const targetUrl = "https://aniyan.to/data/" + path;
  const reqHeaders = { "User-Agent": UA, Accept: "application/json", Referer: "https://aniyan.to/" };
  const signal = AbortSignal.timeout(10000);
  let r = await providerGet(targetUrl, { headers: reqHeaders, signal });
  if (r.status === 403 || r.status >= 500) {
    const wreq = await getWreqFetch().catch(() => null);
    if (wreq) {
      try {
        const wRes = await wreq(targetUrl, { method: "GET", headers: reqHeaders, redirect: "follow", signal });
        if (wRes.ok || wRes.status === 404) r = wRes;
      } catch {}
    }
    if (!r.ok && r.status !== 404) {
      try {
        const warpRes = await fetchViaWarp(targetUrl, { method: "GET", headers: reqHeaders, signal });
        if (warpRes && (warpRes.ok || warpRes.status === 404)) r = warpRes;
      } catch {}
    }
    if (!r.ok && r.status !== 404) {
      try {
        const rRes = await fetchViaCfRelay(targetUrl, "GET", "https://aniyan.to/", UA, undefined, undefined, signal);
        if (rRes && (rRes.ok || rRes.status === 404)) r = rRes;
      } catch {}
    }
  }
  signal.throwIfAborted();
  if (r.status === 404) return null;
  if (!r.ok) throw failure(502, "AniYan HTTP " + r.status);
  return r.json();
}

function matches(show, id, mal, format) {
  if (!(Number(show?.mal_id) > 0) || (mal && Number(show.mal_id) !== Number(mal))) return false;
  const type = String(show.type || "").toUpperCase();
  if ((format === "TV" && type === "MOVIE") || (format === "MOVIE" && type === "TV")) return false;
  // Some TV entries omit ani_id and reuse the movie's MAL ID.
  if (!Number(show.ani_id)) return !!mal && !!format && type === format;
  return Number(show.ani_id) === id;
}

export function mapShow(show, id, mal, format) {
  if (!matches(show, id, mal, format)) return null;
  const episodes = {};
  for (const c of show.chapters || []) {
    const n = Number(c.chapter_number);
    if (!Number.isSafeInteger(n) || n < 1 || !(Number(c.id) > 0)) continue;
    if (Number(c.mal_id) && Number(c.mal_id) !== Number(show.mal_id)) continue;
    episodes[n] = {
      chapter_id: Number(c.id), s_id: Number(c.s_id) || null,
      sub: !!Number(c.is_sub), dub: !!Number(c.is_dub),
      title: c.title || null, updated_at: Number(c.updated_at) || null
    };
  }
  if (!Object.keys(episodes).length) return null;
  return { anilist_id: id, format, mal_id: Number(show.mal_id), slug: show.slug,
    title: show.title, synced_at: Date.now(), episodes };
}

async function discover(id, media) {
  const db = readCatalog();
  const legacy = db.by_anilist?.[id];
  const saved = db.aniyan?.[id];
  if (!media && !saved?.format) media = await getMedia(id).catch(() => null);
  const format = media?.format || saved?.format;
  const mal = media?.idMal || saved?.mal_id || legacy?.mal_id;
  const slug = saved?.slug || legacy?.slug || db.by_mal?.[mal]?.slug;
  async function lookup(value, expected) {
    const data = await aniyanData("anime?slug=" + encodeURIComponent(value));
    const shows = Array.isArray(data?.anime) ? data.anime : [];
    const valid = shows.filter(show => matches(show, id, expected, format));
    const exact = valid.filter(show => show.slug === value);
    const choices = exact.length ? exact : valid.filter(show => Number(show.ani_id) === id);
    if (choices.length !== 1) return null;
    const show = choices[0];
    if (!format && show.type === "Movie" && legacy?.type === "TV") return null;
    return mapShow(show, id, expected, format);
  }
  if (slug) {
    const row = await lookup(slug, mal);
    if (row) return row;
  }
  media ??= await getMedia(id);
  const titles = new Set([media?.title?.english, media?.title?.romaji, legacy?.title].filter(Boolean));
  for (const title of titles) {
    const search = await aniyanData("suggest?q=" + encodeURIComponent(title));
    const match = search?.anime?.find(a => matches(a, id, media?.idMal, format));
    if (!match?.slug) continue;
    const row = await lookup(match.slug, media?.idMal);
    if (row) return row;
  }
  throw failure(404, "No verified AniYan mapping for AniList " + id);
}

export async function catalog(id, { media, force = false, episode, audio } = {}) {
  id = Number(id);
  if (!Number.isSafeInteger(id) || id < 1) throw failure(400, "Invalid AniList ID");
  const saved = readCatalog().aniyan?.[id];
  const age = Date.now() - Math.max(checked.get(id) || 0, saved?.synced_at || 0);
  const usable = saved?.anilist_id === id && (!media?.idMal || saved.mal_id === Number(media.idMal));
  const found = !episode || saved?.episodes?.[episode]?.[audio];
  // Known episodes do not need a new catalog request for every playback.
  if (!force && usable && ((episode && found) || age < (found ? 900000 : 60000))) return saved;
  if (!loading.has(id)) {
    const task = discover(id, media).then(async row => {
      if (saved && JSON.stringify({ ...saved, synced_at: 0 }) === JSON.stringify({ ...row, synced_at: 0 })) {
        checked.set(id, Date.now());
        return saved;
      }
      await updateCatalog(db => ({ ...db, aniyan: { ...db.aniyan, [id]: row } }));
      checked.set(id, Date.now());
      return row;
    }).finally(() => loading.delete(id));
    loading.set(id, task);
  }
  try { return await loading.get(id); }
  catch (e) {
    if (!force && usable && found && e.status !== 404) return saved;
    throw e;
  }
}
