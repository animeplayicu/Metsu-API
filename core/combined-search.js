import { searchAniPM } from "./anipm-search.js";
import { getAsync, isFresh, setAsync } from "./smartcache.js";
import { singleFlight } from "./episode-store.js";

const cooldown = new Map();
async function guarded(name, run) {
  if (cooldown.get(name) > Date.now()) return null;
  try {
    const page = (await run())?.Page;
    if (Array.isArray(page?.media)) return page;
  } catch {}
  if (name !== "al") cooldown.set(name, Math.max(cooldown.get(name) || 0, Date.now() + 15000));
  return null;
}

function normalizeStatus(value) {
  const key = String(value || "").toUpperCase().replaceAll(" ", "_");
  if (["AIRING","CURRENTLY_AIRING","ONGOING"].includes(key)) return "RELEASING";
  if (key === "FINISHED_AIRING") return "FINISHED";
  if (["UPCOMING","NOT_YET_AIRED"].includes(key)) return "NOT_YET_RELEASED";
  return key;
}

async function reanime({ search, page, perPage }) {
  const offset = (page - 1) * perPage;
  const qs = new URLSearchParams({ q: search, offset, limit: perPage });
  const r = await fetch("https://reanime.cz/api/v1/search?" + qs, { signal: AbortSignal.timeout(1750) });
  if (r.status === 429) cooldown.set("re", Date.now() + 60000);
  if (!r.ok) return null;
  const data = await r.json();
  if (!Array.isArray(data?.results) || Number(data.offset) !== offset) return null;
  const media = [];
  for (const s of data.results) {
    if (!s?.title || s.is_adult || s.adult || !/^(G|PG|PG-13|R -|R\s*17)/i.test(s.rating || "")) continue;
    const cover = s.cover_image || {};
    media.push({ id: Number(s.anilist_id), idMal: Number(s.mal_id) || null,
      title: s.title, format: s.format, status: normalizeStatus(s.status),
      season: s.season, seasonYear: s.season_year, genres: s.genres, episodes: s.episodes,
      duration: parseInt(s.duration, 10), popularity: s.popularity, averageScore: s.average_score,
      coverImage: { ...cover, extraLarge: cover.extra_large } });
  }
  return { Page: { media, pageInfo: { hasNextPage: offset + data.results.length < data.total } } };
}

const norm = s => String(s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
export function mergeSearch(groups, query) {
  const ids = new Map(), mal = new Map(), score = new Map();
  const q = norm(query);
  for (const group of groups) {
    for (const [i, row] of group.entries()) {
      if (!row?.title || row.isAdult) continue;
      const id = Number(row.id) || (row.idMal && mal.get(row.idMal));
      if (!Number.isSafeInteger(id) || id < 1) continue;
      if (row.idMal) {
        if (!mal.has(row.idMal)) mal.set(row.idMal,id);
        else if (mal.get(row.idMal) !== id) mal.set(row.idMal,null);
      }
      const current = ids.get(id) || { id, title: {}, coverImage: {} };
      for (const [k,v] of Object.entries(row)) {
        if (k === "title" || k === "coverImage") {
          for (const [field,value] of Object.entries(v || {})) current[k][field] ||= value;
        } else if (k !== "id" && v) current[k] ||= v;
      }
      ids.set(id,current);
      const titles = Object.values(row.title).map(norm).filter(Boolean);
      const rank = q && titles.includes(q) ? 1000 : q && titles.some(t=>t.startsWith(q)) ? 100 : 0;
      score.set(id,Math.max(score.get(id) ?? -Infinity,rank-i));
    }
  }
  return [...ids.values()].sort((a,b)=>score.get(b.id)-score.get(a.id));
}

export async function combinedSearch(vars, primary) {
  const key = "title:v1:" + JSON.stringify([vars.search,vars.sort]);
  const start = (vars.page - 1) * vars.perPage;
  const end = start + vars.perPage;
  let state = await getAsync(key);
  state = isFresh(state) ? state.data : { rows: [], batch: 0, more: [true, true, false], partial: false };
  // Fixed upstream batches let different UI page sizes share one ranked result set.
  const maxSteps = Math.min(12, Math.max(2, Math.ceil((end - state.rows.length) / 50) + 2));
  for (let step = 0; step < maxSteps && state.rows.length < end && state.more.some(Boolean); step++) {
    const prev = state;
    state = await singleFlight(key + ":" + prev.batch, async () => {
      const args = { ...vars, page: prev.batch + 1, perPage: 50 };
      const [pm, re] = await Promise.all([
        prev.more[0] && guarded("pm", () => searchAniPM(args)),
        prev.more[1] && guarded("re", () => reanime(args))
      ]);
      // Only fall back to AniList when both AniPM and ReAnime are unavailable/down.
      const al = (!pm && !re) ? await guarded("al", () => primary(args)) : null;
      const pages = [pm, re, al];
      if (!pages.some(Boolean)) return null;
      const partial = Boolean(prev.partial) || (!al && ((prev.more[0] && !pm) || (prev.more[1] && !re))) || Boolean(al);
      const existing = new Set(prev.rows.map(m => m.id));
      const added = mergeSearch(pages.map(p => p?.media || []), vars.search).filter(m => !existing.has(m.id));
      const rows = prev.rows.concat(added);
      const more = pages.map(p => !!p?.pageInfo?.hasNextPage);
      const result = { rows, more, batch: args.page, partial };
      if (rows.length || !more.some(Boolean)) {
        const ttlMs = !rows.length ? 60000 : partial ? 300000 : 1800000;
        await setAsync(key, result, ttlMs);
      }
      return result;
    });
    if (!state) {
      if (prev.rows.length <= start) return null;
      state = { ...prev, partial: true };
      break;
    }
  }
  if (start >= state.rows.length && state.more.some(Boolean)) return null;
  const total = state.rows.length + Number(state.more.some(Boolean));
  return { Page: { media: state.rows.slice(start,end), pageInfo: { total, currentPage: vars.page,
    lastPage: Math.max(1,Math.ceil(total / vars.perPage)), hasNextPage: total > end }, partial: !!state.partial } };
}
