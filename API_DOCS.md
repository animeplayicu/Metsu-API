# Metsu-API (`api.animetsu.site`) — Complete API Documentation

> **Base URL (Production):** `https://api.animetsu.site`  
> **Prefixes:** Both `/v2/api/anime/...` (OG v2 compatible) and `/api/anime/...` (short) work identically.

---

## 1. Health & Monitoring

| Method | Endpoint | Description | Cache |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` (`/healthz`, `/livez`, `/readyz`) | Server health check (`{ ok: true, status: "healthy" }`) | `no-store` |
| `GET` | `/ping` | Simple liveness probe (`"pong"`) | `no-store` |

---

## 2. Discovery, Home & Catalog

### Home & Rails
| Method | Endpoint | Description | CDN Cache |
| :--- | :--- | :--- | :--- |
| `GET` | `/v2/api/anime/home` (`/api/home`) | Returns `{ trending, seasonal, popular, top, upcoming }` | `600s` (10m) |
| `GET` | `/api/trending` | Trending anime array | `600s` (10m) |
| `GET` | `/api/season` | Current season anime array | `600s` (10m) |
| `GET` | `/api/popular` | All-time popular anime array | `600s` (10m) |
| `GET` | `/api/top-rated` | Top rated anime array | `600s` (10m) |
| `GET` | `/api/upcoming` | Upcoming (`NOT_YET_RELEASED`) anime array | `600s` (10m) |

### Infinite Recent Episodes
| Method | Endpoint | Query Params | Sources | CDN Cache |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/v2/api/anime/recent` (`/api/recent`) | `page=1`, `per_page=12` | AniPM + ReAnime + Batch AniList GraphQL | `300s` |

**Response Shape:**
```json
{
  "results": [
    {
      "id": "21",
      "anilist_id": 21,
      "mal_id": 21,
      "ep_num": 1180,
      "ep_name": "Episode 1180",
      "aired_at": 1795948000000,
      "title": { "english": "ONE PIECE", "romaji": "ONE PIECE", "native": "ONE PIECE" },
      "img": "https://s4.anilist.co/...",
      "banner_image": "https://s4.anilist.co/...",
      "sub": true,
      "dub": false
    }
  ],
  "total": 240,
  "current_page": 1,
  "has_next_page": true,
  "last_page": 20
}

```

Recent releases refresh on demand after 5 minutes. A bounded in-memory feed retains up to 2500 entries until restart. Episode lists and cards use Smart Cache (CACHE_ENABLED=true). No episode database or recent polling is required. Keep the data directory mounted for views and provider catalogs.

### Search, Schedule & Random

Unfiltered title searches use AniList, AniPM Partner and ReAnime concurrently. Default and relevance searches rank exact titles first. Filtered searches and browse use AniList. Search and Recent totals include a one-item lookahead when more upstream pages are available. Empty searches cache for at most 60 seconds. Provider outages return 503 when no usable response is available.

Set `ANIMESCHEDULE_TOKEN` on the server to use AnimeSchedule v3 UTC timetable times for matched SUB/DUB entries and smart expiry. Existing providers supply the list and IDs. Unmatched entries and upstream failures keep the existing times. Weekly lookups are shared for 15 minutes.

| Method | Endpoint | Query Params | CDN Cache |
| :--- | :--- | :--- | :--- |
| `GET` | `/v2/api/anime/search` (`/api/search`) | `query`, `page`, `per_page`, `sort`, `season`, `year`, `status`, `genres`, `format`, `tags`, `country`, `source` | Title 30m, browse 5m |
| `GET` | `/v2/api/anime/schedule` (`/api/schedule`) | `date=YYYY-MM-DD` (optional, defaults to today UTC) | `900s` (15m) |
| `GET` | `/v2/api/anime/random` (`/api/random`) | — | `no-store` |

### Filter Enums
| Method | Endpoint | CDN Cache |
| :--- | :--- | :--- |
| `GET` | `/api/genres` | `2592000s` (30d) |
| `GET` | `/api/formats` | `2592000s` (30d) |
| `GET` | `/api/statuses` | `2592000s` (30d) |
| `GET` | `/api/seasons` | `2592000s` (30d) |
| `GET` | `/api/sorts` | `2592000s` (30d) |

---

## 3. Anime Info, Episode List, Sub/Dub & Views

### Anime Info
```text
GET /v2/api/anime/info/:id    (alias: /api/anime/:id)
```
- **Data:** Full AniList metadata, clean `seasons` list, `characters`, `recommendations`, `relations`, plus cover image fallback when `bannerImage` is missing.
- Finished info has a 30-day edge limit. Ongoing info uses up to one hour. AniPM fallback responses use 60 seconds.

### Multi-Source Episode List
```text
GET /v2/api/anime/eps/:id     (alias: /api/anime/:id/episodes)
```
- Combines AniPM Partner, AniPM, ReAnime, mapped AniYan chapters and AniZip/TMDB. AniList is a fallback.
- Complete finished lists use up to 30 days. Ongoing lists use schedule-based expiry from 60 seconds to 24 hours, capped by the remaining time until airing. Missing schedules use 5 minutes. The CDN receives the remaining lifetime. Browser caching is capped at 30 seconds. Embedded views and audio flags can lag behind their separate endpoints.

### Sub / Dub Availability Check
```text
GET /v2/api/anime/audio/:id         (alias: /v2/api/anime/subdub/:id)
GET /v2/api/anime/audio/:id/:ep     (alias: /v2/api/anime/subdub/:id/:ep)
```
- **Sources:** Checks **AniPM + ReAnime** in parallel.
- Positive finished audio results have a 7-day edge limit. Ongoing results follow SUB and DUB airing times with a 5-minute fallback. Empty availability uses no-store.

**Episode Response Example:**
```json
{
  "anilistId": 21,
  "episode": 1160,
  "sub": true,
  "dub": true,
  "sources": {
    "anipm": { "sub": true, "dub": true },
    "reanime": { "sub": true, "dub": true }
  }
}
```

### Episode Views Counter (VPS SQLite)
```text
GET  /v2/api/anime/views/:id/:ep    (Read count, 60s cache)
POST /v2/api/anime/views/:id/:ep    (Increment +1, no-store)
```
- **Storage:** `Metsu-API/data/views.db` (`node:sqlite`, JSON fallback `data/views.json`).
- **Auto-Migration:** On first access for an episode not yet in `views.db`, fetches the legacy count from `hitscounter.dev` (`nocount=1`) and saves it permanently.

---

## 4. Streaming, Servers & Downloads

### Dynamic Server List
```text
GET /v2/api/anime/servers/:id/:ep
```
- Releasing titles use `ree` (default), `sun`, `kite`, `pam`, `aniyan`, `cloud`.
- Finished titles use `kite` (default), `ree`, `sun`, `pam`, `aniyan`, `cloud`.

### Unified Stream Resolver (`oppai` / `watch`)
```text
GET /v2/api/anime/oppai/:id/:ep?server=auto&source_type=sub
GET /api/anime/:id/watch/:ep?server=auto&source_type=sub
GET /api/watch?id=:id&ep=:ep&server=auto&source_type=sub
```
- Server options include `auto`, `ree`, `sun`, `kite`, `pam`, `aniyan`, `cloud` and `gg`.
- `source_type`: `sub` | `dub`
- Returns `{ headers, sources, subtitles, subs, skips, intro, outro, server }`.

### Downloads (Pahe + ReAnime FlixCloud)
```text
GET /v2/api/anime/dl/:id/:ep?audio=sub
GET /downloads/:id/:ep?audio=sub
GET /downloads/:id/:audio/:ep
GET /api/anime/:id/downloads/:ep?audio=sub
```
- **Sources:** `mapper.nekostream.site` (**Pahe** `1080p`/`720p`/`360p`) + `reanime.cz/api/flix` (**FlixCloud** `https://flixcloud.cc/d/...?v=2`).
- **CDN Cache:** **30 days (`2592000s`)** when `downloads.length > 0`; `no-store` if empty.

---

## 5. Universal Media Proxy

```text
GET /proxy?url=<encoded_url>&ref=<encoded_referer>
GET /api/proxy/hls?url=...
GET /api/proxy/subtitle?url=...
```
- **HLS (`.m3u8` / `.ts` / AES-128 / FlixCloud XOR):** Rewrites playlist URIs and unwraps disguised segments with `1-year` edge cache.
- **MP4 (AnimeGG):** Streams directly with `HTTP 206 Partial Content` & `Range` support (`no-store`, `Vary: Origin, Range`).
- **Subtitles (`.vtt` / `.srt`):** Forces `Content-Type: text/vtt; charset=utf-8` on `.vtt` with CORS enabled.

---

## 6. Direct Provider Routes (Legacy / Internal)
- `GET /map/:id` — ID mapping (`anilist`, `mal`, `kitsu`, `anidb`)
- `GET /episodes/:id` & `/episodes/:providers/:id` — Per-provider episode mappings
- `GET /watch/:provider/:id/:audio/:provider-:ep` — Raw provider watch JSON (`reanime`, `aniyan`, `animegg`, `aniwaves`, `anipmbeta`, etc.)
- `GET /stream/:provider/:id/:audio/:ep` — Raw `.m3u8` playlist (`reanime`, `aniyan`, `aniwaves`, `anipmbeta`)

---

### ReAnime HLS

- GET /watch/reanime/16498/sub/reanime-1 returns watch JSON. Use `proxied_stream_url` for playback.
- GET /stream/reanime/16498/dub/1 returns the M3U8 playlist.
- GET /oppai/16498/1?server=ree uses the same resolver for the frontend.

The watch field `source` is `flixcloud` for a direct catalog match or `reanime` for the fallback.
The resolver checks the playlist, AES-128 key when present, and the first media segment.
The fallback checks available ReAnime servers concurrently. Only the first validated HLS source is returned.
Watch results are cached for 60 seconds. Each catalog and playback stage has a 20-second budget.

#### Catalog proxy

Set `FLIX_CATALOG_PROXY` to the HTTPS URL of the deployed proxy Worker (for example, `https://relay.example.com/proxy`). Configure the same `PROXY_SECRET` on the Worker and API. Restart the API after updating the environment.

The API sends a signed GET with a `url` query parameter for FlixCloud `/videos/raw` and ReAnime `/api/flix/`. A configured relay failure never triggers a direct retry. If `FLIX_CATALOG_PROXY` is empty, the API checks `CF_PROXY_RELAY`. Without either setting, it keeps the previous direct connection. The catalog proxy does not change the network path for player HTML, playback tokens or video segments.

The API combines simultaneous lookups, caches successful nonempty metadata for five minutes per process and observes HTTP 429 backoff. Run `node --test scripts/flix-catalog.test.js` to test the signed Worker locally.

### Anikoto HLS

- GET /watch/anikoto/16498/sub/anikoto-1 returns a validated HLS playlist URL.
- GET /stream/anikoto/16498/dub/1 redirects to the proxy playlist.
- GET /download/anikoto/16498/sub/1 resolves downloads independently. The fast watch response includes only cached downloads.

AniList and MAL lookups run concurrently. When both fail, the provider tries the saved episode embed ID and then the Anikoto website. The response field `source` identifies the winning route as `megaplay-ani`, `megaplay-mal`, `megaplay-s-2`, or `anikoto-site`.
Validated watch results are cached in memory for up to 30 seconds. A confirmed mapping miss is skipped for up to 60 seconds. Add `?refresh=1` to watch or stream to retry immediately after a playback error.
The site fallback stores episode IDs under `anikoto_embed_ids` in the shared catalog, keyed by AniList ID, audio and episode. Signed playlist URLs are never written there.

### AniYan

Use a numeric AniList ID and either `sub` or `dub`. Kotoplay is independent.

| Request | Response |
| --- | --- |
| GET /episodes/aniyan/16498?map=false | AniYan episode lists with chapter_id and s_id |
| GET /watch/aniyan/16498/sub/aniyan-1 | First validated HLS playlist, proxy URL, subtitles and available skip times |
| GET /stream/aniyan/16498/dub/1 | HTTP 302 to the signed proxy playlist when signing is enabled |
| GET /download/aniyan/16498/sub/1 | Available download links, or an empty list |
| GET /oppai/16498/1?server=aniyan | Frontend player response |

Watch and stream accept `?refresh=1` to bypass the 30-second in-memory stream cache.
Use `proxied_stream_url` for playback. An unavailable audio or episode returns 404.
If all playlists fail validation, the provider returns 502.

The shared `data/anikoto_database.json` stores AniYan metadata under
`aniyan[AniList ID].episodes[episode number]`. Keep the data directory writable.
Missing mappings are fetched on demand. Episode lists refresh after 15 minutes on request.
Run `node scripts/aniyan-sync.js 16498 21` to refresh selected shows immediately.
Run `node scripts/aniyan.test.js` for offline mapping and database tests.

## 7. Deployment Checklist
1. Ensure `.env` on VPS has `CACHE_ENABLED=true` (plus `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` if using Redis).
2. Use **Node.js 22.5+** on VPS so `node:sqlite` powers `data/views.db` (otherwise falls back to `data/views.json`).
3. Deploy `proxy/_worker.js` to Cloudflare Workers and purge `/proxy` cache once.
4. Keep User/Auth/D1 endpoints (`Auth`, `History`, `Watchlist`, `Threads`, `Reactions`, `Notifications`) on `animetsu-v2.1` Cloudflare Pages.

### Manual Anikoto sync

POST /sync/anikoto requires Authorization Bearer with the server-only ANIKOTO_SYNC_TOKEN. Leaving it blank disables manual sync. The six-hour job remains enabled. Concurrent calls in one process share a run.
