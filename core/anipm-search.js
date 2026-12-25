export function canSearchAniPM(vars) {
  return !!vars.search && !vars.season && !vars.seasonYear && !vars.status &&
    !vars.format && !vars.countryOfOrigin && !vars.source && !vars.genre_in &&
    !vars.tag_in && ["POPULARITY_DESC", "SEARCH_MATCH"].includes(vars.sort[0]);
}

const statuses = {
  FINISHED: "FINISHED", FINISHED_AIRING: "FINISHED", AIRING: "RELEASING",
  CURRENTLY_AIRING: "RELEASING", ONGOING: "RELEASING", UPCOMING: "NOT_YET_RELEASED",
  NOT_YET_AIRED: "NOT_YET_RELEASED", CANCELLED: "CANCELLED", HIATUS: "HIATUS"
};
let retryAt = 0;
export async function searchAniPM(vars) {
  if (!canSearchAniPM(vars) || Date.now() < retryAt) return null;
  const { search, page, perPage } = vars;
  const query = new URLSearchParams({ q: search, page, limit: perPage });
  const res = await fetch("https://ani.pm/api/partner/v1/titles?" + query, {
    headers: { Accept: "application/json" }, signal: AbortSignal.timeout(1750)
  });
  if (res.status === 429) retryAt = Date.now() + (Number(res.headers.get("retry-after")) || 60) * 1000;
  if (!res.ok) return null;
  const body = await res.json();
  if (!Array.isArray(body?.data) || Number(body.page) !== page || Number(body.limit) !== perPage ||
      !Number.isSafeInteger(body.total) || body.total < 0) return null;
  const seen = new Set();
  const media = [];
  for (const s of body.data) {
    const id = Number(s?.anilistId);
    if (!s?.title || s.adult !== false) continue;
    const hasId = Number.isSafeInteger(id) && id > 0;
    if (!hasId && !(Number(s.malId) > 0)) continue;
    if (hasId && seen.has(id)) continue;
    if (hasId) seen.add(id);
    const status = String(s.status || "").toUpperCase().replaceAll(" ", "_");
    media.push({
      id: hasId ? id : null, idMal: Number(s.malId) || null,
      title: { english: s.title, romaji: s.title, native: s.nativeTitle },
      status: statuses[status] || status, format: s.format?.toUpperCase(),
      season: s.season?.toUpperCase(), seasonYear: s.year,
      coverImage: { large: s.poster }, bannerImage: s.banner,
      episodes: s.episodes?.total, duration: s.durationMinutes,
      averageScore: Math.round(Number(s.score) * 10), genres: s.genres, description: s.synopsis
    });
  }
  const lastPage = Math.max(1, Math.ceil(body.total / perPage));
  return { fromAniPM: true, Page: { media, pageInfo: {
    currentPage: page, total: body.total, lastPage, hasNextPage: body.hasMore ?? page < lastPage
  } } };
}
