import { scheduledTimes } from "./animeschedule.js";
import { partner } from "./episode-sync.js";
import { readCard, singleFlight } from "./episode-store.js";

const DAY = 86400;
export function episodeLifetime(events, latest, now = Date.now()) {
  let next = Infinity;
  for (const { number, at } of events) {
    if (!Number.isSafeInteger(number) || number <= latest || !Number.isFinite(at) || at <= 0) continue;
    if (at <= now) {
      if (at >= now - DAY * 1000) next = Math.min(next, 120);
      continue;
    }
    const left = Math.floor((at - now) / 1000);
    // A schedule that jumped ahead can mean the provider still lacks the aired episode.
    const cap = number > latest + 1 ? 120 :
      left >= 5 * DAY ? DAY :
      left >= DAY ? 43200 :
      left >= 21600 ? 10800 :
      left >= 3600 ? 1800 :
      left >= 600 ? 300 : 60;
    next = Math.min(next, left, cap);
  }
  return Number.isFinite(next) ? next : 300;
}

let calendar;
async function schedule() {
  if (calendar?.expires > Date.now()) return calendar.events;
  return singleFlight("episode-calendar", async () => {
    const events = new Map();
    function add(id, ep, date, kind = "sub") {
      const at = date;
      if (!Number(id) || !Number.isFinite(at)) return;
      const key = kind === "dub" ? "dub:" + Number(id) : Number(id);
      if (!events.has(key)) events.set(key, []);
      events.get(key).push({ number: Number(ep), at });
    }
    const [pm, re] = await Promise.all([
      partner("schedule"),
      fetch("https://reanime.cz/api/v1/schedule?tz=UTC&week=0", { signal: AbortSignal.timeout(2500) })
        .then(r => r.ok ? r.json() : null).catch(() => null)
    ]);
    const entries = [];
    for (const s of Array.isArray(pm) ? pm : []) {
      if (s && ["sub","dub"].includes(s.kind)) entries.push({ anilist_id: s.anilistId,
        title: { english: s.title, native: s.nativeTitle }, ep_num: s.episode, air_type: s.kind,
        airing_at: Date.parse(s.airingAt), delayed: s.delayed });
    }
    const extra = [];
    for (const day of Array.isArray(re?.schedule) ? re.schedule : []) {
      for (const e of Array.isArray(day?.episodes) ? day.episodes : []) {
        if (e && ["sub","dub"].includes(e.air_type)) extra.push({ anilist_id: e.anilist_id,
          title: e.title, ep_num: e.episode_number, air_type: e.air_type,
          airing_at: Date.parse(e.episode_date), delayed: e.airing_status === "delayed-air" });
      }
    }
    const adjusted = await Promise.all([entries, extra].map(rows => scheduledTimes(rows, new Date())));
    for (const row of adjusted.flat()) {
      if (!row.delayed && Number.isFinite(row.airing_at)) add(row.anilist_id, row.ep_num, row.airing_at, row.air_type);
    }
    calendar = { events, expires: Date.now() + (events.size ? 900000 : 60000) };
    return events;
  });
}

export async function airingEvents(id, media) {
  const events = [...((await schedule()).get(id) || [])];
  let next = media?.nextAiringEpisode || readCard(id)?.nextAiringEpisode;
  if (!next?.airingAt && !events.some(e => e.at > Date.now())) {
    try {
      const r = await fetch("https://graphql.anilist.co", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "query($id:Int){Media(id:$id,type:ANIME){nextAiringEpisode{episode airingAt}}}", variables: {id} }),
        signal: AbortSignal.timeout(1800)
      });
      if (r.ok) next = (await r.json())?.data?.Media?.nextAiringEpisode;
    } catch {}
  }
  if (next?.airingAt) events.push({ number: Number(next.episode), at: Number(next.airingAt) * 1000 });
  return events;
}

export async function audioLifetime(id, media, flags) {
  const events = await airingEvents(id, media);
  const dubEvents = (await schedule()).get("dub:" + id) || [];
  let sub = 0, dub = 0;
  for (const [n, audio] of flags) {
    if (audio.sub) sub = Math.max(sub, n);
    if (audio.dub) dub = Math.max(dub, n);
  }
  const ttl = episodeLifetime(events, sub);
  return dubEvents.some(e => e.number > dub)
    ? Math.min(ttl, episodeLifetime(dubEvents, dub)) : ttl;
}
