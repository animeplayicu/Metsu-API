import { singleFlight } from "./episode-store.js";

const weeks = new Map();
const day = 86400000;
let retryAt = 0;

export function isoWeek(date) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = d.getUTCFullYear();
  return { year, week: 1 + Math.floor((d - Date.UTC(year, 0, 1)) / (7 * day)) };
}

async function timetable(date, token) {
  const { year, week } = isoWeek(date);
  const key = year + "-" + week;
  const cached = weeks.get(key);
  if (cached?.until > Date.now()) return cached.rows;
  if (Date.now() < retryAt) return [];
  return singleFlight("as:" + key, async () => {
    try {
      const query = new URLSearchParams({ year, week, tz: "UTC" });
      const res = await fetch("https://animeschedule.net/api/v3/timetables?" + query, {
        headers: { Authorization: "Bearer " + token, Accept: "application/json" },
        signal: AbortSignal.timeout(2500), redirect: "error"
      });
      if (!res.ok) {
        retryAt = Date.now() + ([401,403,429].includes(res.status) ? 900000 : 60000);
        console.warn("[AnimeSchedule] HTTP", res.status);
        return [];
      }
      const rows = await res.json();
      if (!Array.isArray(rows)) return [];
      if (weeks.size >= 8) weeks.delete(weeks.keys().next().value);
      weeks.set(key, { rows, until: Date.now() + 900000 });
      return rows;
    } catch {
      retryAt = Date.now() + 60000;
      return [];
    }
  });
}

const names = t => [t?.english, t?.romaji, t?.native, t?.title]
  .filter(x => typeof x === "string" && x.trim())
  .map(x => x.normalize("NFKC").trim().toLowerCase());

// Preserve local IDs and artwork. Only replace the time for a unique matching episode.
export function applyTimetable(items, rows) {
  const matches = new Map();
  for (const r of rows) {
    if (!r || !["sub","dub"].includes(r.airType) || !Number.isFinite(Date.parse(r.episodeDate))) continue;
    const titles = names(r);
    const id = Number(r.anilistId || r.aniListId);
    const candidates = items.filter(x =>
      x.air_type === r.airType && Number(x.ep_num) === Number(r.episodeNumber) &&
      Math.abs(x.airing_at - Date.parse(r.episodeDate)) < 3 * day &&
      (id ? Number(x.anilist_id) === id : names(x.title).some(t => titles.includes(t))));
    if (candidates.length !== 1) continue;
    const item = candidates[0];
    matches.set(item, matches.has(item) ? null : r);
  }
  return items.map(item => {
    const r = matches.get(item);
    if (!r) return item;
    const ms = Date.parse(r.episodeDate);
    return { ...item, airing_at: ms, aired_at: ms,
      ...("airingAt" in item ? { airingAt: ms / 1000 } : {}),
      delayed: r.airingStatus === "delayed-air" ? r.delayedText || "Delayed" : null };
  });
}

export async function scheduledTimes(items, date) {
  const token = process.env.ANIMESCHEDULE_TOKEN?.trim();
  if (!token || !items.length || Math.abs(+date - Date.now()) > 21 * day) return items;
  const rows = await Promise.all([-1,0,1].map(n => timetable(+date + n * 7 * day, token)));
  return applyTimetable(items, rows.flat());
}
