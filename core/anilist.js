import { fetchViaWarp } from "../proxy/_worker.js";

const __name = (fn, _) => fn;

var resolved = new Map();
var inflight = new Map();
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
var ARM = "https://arm.haglund.dev/api/v2/ids";
var ANILIST_WEB = "https://anilist.co";

const AL_STATUS_MAP = {
  RELEASING: "RELEASING",
  FINISHED: "FINISHED",
  NOT_YET_RELEASED: "NOT_YET_RELEASED",
  CANCELLED: "FINISHED",
  HIATUS: "HIATUS",
};

function cookiesFromHeaders(headers) {
  const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie")].filter(Boolean);
  return values.map((value) => String(value).split(";")[0]).join("; ");
}

async function mediaFromResponse(res) {
  if (!res?.ok) return null;
  try {
    const json = await res.json();
    return json.data?.Media ?? null;
  } catch {
    return null;
  }
}

async function fetchFromAniListWeb(body) {
  const home = await fetch(`${ANILIST_WEB}/`, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  }).catch(() => null);
  if (!home?.ok) return null;
  const html = await home.text();
  const token = html.match(/window\.al_token\s*=\s*"([^"]+)"/)?.[1];
  const cookie = cookiesFromHeaders(home.headers);
  if (!token || !cookie) return null;
  const res = await fetch(`${ANILIST_WEB}/graphql`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UA,
      Referer: `${ANILIST_WEB}/home`,
      "x-csrf-token": token,
      schema: "default",
      Cookie: cookie,
    },
    body,
  }).catch(() => null);
  return mediaFromResponse(res);
}

async function fetchFromAniList(id) {
  const fullQuery = `query($id:Int){Media(id:$id,type:ANIME){id idMal title{english romaji native} status format episodes seasonYear startDate{year} genres synonyms nextAiringEpisode{episode airingAt timeUntilAiring}}}`;
  const body = JSON.stringify({ query: fullQuery, variables: { id } });
  const res = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "User-Agent": UA },
    body,
    signal: AbortSignal.timeout(4500),
  }).catch(() => null);
  const direct = await mediaFromResponse(res);
  if (direct) return direct;
  const warpRes = await fetchViaWarp("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body,
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  return await mediaFromResponse(warpRes) ?? fetchFromAniListWeb(body);
}

async function fetchFromAnizip(id) {
  const res = await fetch(`https://api.ani.zip/mappings?anilist_id=${id}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(4500),
  }).catch(() => null);
  if (!res?.ok) return null;
  return res.json().catch(() => null);
}

async function fetchFromJikan(malId) {
  if (!malId) return null;
  const res = await fetch(`https://api.jikan.moe/v4/anime/${malId}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(4500),
  }).catch(() => null);
  if (!res?.ok) return null;
  const json = await res.json().catch(() => null);
  return json?.data ?? null;
}

const JIKAN_STATUS_MAP = {
  "Currently Airing": "RELEASING",
  "Finished Airing": "FINISHED",
  "Not yet aired": "NOT_YET_RELEASED",
};

async function getMedia(anilistId) {
  const id = Number(anilistId);
  const cached = resolved.get(id);
  if (cached && Date.now() < cached.expiresAt) return cached.media;
  if (inflight.has(id)) return inflight.get(id);
  const promise = (async () => {
    const [arm, al] = await Promise.all([
      fetch(`${ARM}?source=anilist&id=${id}`, {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(4500),
      }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetchFromAniList(id)
    ]);

    let az = null;
    let jk = null;
    if (!al) {
      const [azRes, jkRes] = await Promise.all([
        fetchFromAnizip(id),
        arm?.myanimelist ? fetchFromJikan(arm.myanimelist) : Promise.resolve(null),
      ]);
      az = azRes;
      jk = jkRes;
      const malHint = az?.mappings?.mal_id ?? arm?.myanimelist ?? null;
      if (!jk && malHint && malHint !== arm?.myanimelist) {
        jk = await fetchFromJikan(malHint);
      }
      const hasAzTitle = Boolean(az?.titles?.en || az?.titles?.["x-jat"] || az?.titles?.ja);
      if (!hasAzTitle && !jk) {
        throw new Error(`No data found for AniList ID ${id}`);
      }
    }

    const statusConfirmed = Boolean(al || jk);
    const media = al
      ? {
          id,
          idMal: al.idMal ?? arm?.myanimelist ?? null,
          title: {
            english: al.title?.english ?? null,
            romaji: al.title?.romaji ?? null,
            native: al.title?.native ?? null,
          },
          status: AL_STATUS_MAP[al.status] ?? "RELEASING",
          format: al.format ?? null,
          episodes: al.episodes ?? null,
          seasonYear: al.seasonYear ?? null,
          startDate: al.startDate ?? null,
          genres: Array.isArray(al.genres) ? al.genres : [],
          nextAiringEpisode: al.nextAiringEpisode ?? null,
          synonyms: Array.isArray(al.synonyms) ? al.synonyms : [],
          _statusConfirmed: true,
        }
      : {
          id,
          idMal: az?.mappings?.mal_id ?? arm?.myanimelist ?? jk?.mal_id ?? null,
          title: {
            english: az?.titles?.en ?? jk?.title_english ?? jk?.title ?? null,
            romaji: az?.titles?.["x-jat"] ?? jk?.title ?? az?.titles?.en ?? null,
            native: az?.titles?.ja ?? jk?.title_japanese ?? null,
          },
          status: JIKAN_STATUS_MAP[jk?.status] ?? "RELEASING",
          format: az?.mappings?.type ?? jk?.type ?? null,
          episodes: az?.episodeCount ?? jk?.episodes ?? null,
          seasonYear: jk?.year ?? null,
          startDate: jk?.year ? { year: jk.year } : null,
          genres: Array.isArray(jk?.genres) ? jk.genres.map((g) => g.name).filter(Boolean) : [],
          nextAiringEpisode: null,
          synonyms: Array.isArray(jk?.title_synonyms) ? jk.title_synonyms : [],
          _statusConfirmed: statusConfirmed,
        };
    const ttlMs = !statusConfirmed
      ? 2 * 60_000
      : media.status === "FINISHED"
        ? 24 * 60 * 60_000
        : 60 * 60_000;
    resolved.set(id, { media, expiresAt: Date.now() + ttlMs });
    inflight.delete(id);
    return media;
  })().catch((e) => {
    inflight.delete(id);
    throw e;
  });
  inflight.set(id, promise);
  return promise;
}
__name(getMedia, "getMedia");

function forgetMedia(anilistId) {
  resolved.delete(Number(anilistId));
}

export { getMedia, forgetMedia };
