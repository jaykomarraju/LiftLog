# LiftLog — Build & Deploy Specification

A single-user workout tracker for a 6-day Upper/Lower/Push/Pull/Legs split. Personal use, mobile-first, installable to an iPhone home screen as a PWA. Deployed entirely on Cloudflare's free tier.

This document is the source of truth for a build agent. Implement exactly as specified; where something is marked *(optional)* or *(future)*, skip it for v1 unless time allows.

---

## 1. Goal

The owner trains 6 days/week and needs a fast way to log **weight, sets, and reps** per exercise on the gym floor, then review progress and export the data. The single most important interaction is **progressive overload**: when logging an exercise, the app must show last session's numbers for that exercise so the user knows what to beat.

A separate device (Fitbit Air / Google Health) already handles recovery, sleep, and cardio — this app does **not** duplicate that. It only optionally records a daily Readiness score (0–100) alongside the lifting log so both streams can be reviewed together.

---

## 2. Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Runtime | Cloudflare Workers | Single Worker serves both the API and the static frontend. |
| Database | Cloudflare D1 (SQLite) | Server-side persistence on the free tier. |
| Static hosting | Workers Static Assets (`assets` binding) | Do **not** use Cloudflare Pages — new projects should deploy to Workers directly. |
| CLI | Wrangler v4 | Config in `wrangler.jsonc`. |
| Frontend | Vanilla HTML/CSS/JS, single `index.html` | No framework, no build step. Keep it one file plus a manifest, service worker, and icons. |
| Node | 18+ (20+ recommended) | Required by current Wrangler tooling. |

Rationale for the single-Worker model: requests for static assets are served directly and free; requests under `/api/*` invoke the Worker, which talks to D1 via an in-process binding (no network hop, no auth). This is the current Cloudflare-recommended pattern.

---

## 3. Project structure

```
lift-log/
├── package.json
├── wrangler.jsonc
├── schema.sql
├── src/
│   └── index.js            # Worker: API + static asset fallback
└── public/                 # served as static assets
    ├── index.html          # entire app (HTML + CSS + JS inline)
    ├── manifest.webmanifest
    ├── sw.js               # service worker (offline shell)
    ├── icon-192.png
    ├── icon-512.png
    └── apple-touch-icon.png  # 180×180
```

---

## 4. Data model (D1)

`schema.sql`:

```sql
CREATE TABLE IF NOT EXISTS sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  date        TEXT NOT NULL,            -- ISO date, e.g. 2026-06-17
  day_type    TEXT NOT NULL,            -- Upper | Lower | Push | Pull | Legs
  readiness   INTEGER,                  -- 0–100, nullable (from Fitbit Air)
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL,
  exercise    TEXT NOT NULL,
  set_index   INTEGER NOT NULL,         -- 1-based order within the exercise
  weight      REAL,                     -- unit per user setting; default lb
  reps        INTEGER,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sets_session  ON sets(session_id);
CREATE INDEX IF NOT EXISTS idx_sets_exercise ON sets(exercise);
CREATE INDEX IF NOT EXISTS idx_sessions_date ON sessions(date);
```

Notes:
- One `sessions` row per workout. One `sets` row per logged set.
- `exercise` is stored as the display name string (the program is defined client-side; the DB just records whatever exercise name was logged, which keeps custom/substituted exercises working).
- D1 does not enforce foreign keys unless `PRAGMA foreign_keys=ON`; the Worker should delete child `sets` explicitly on session delete rather than rely on cascade.

---

## 5. API contract

All endpoints are under `/api/`. Requests/responses are JSON unless noted. The Worker returns `{ "error": "<message>" }` with an appropriate status on failure.

### GET `/api/sessions`
Returns all sessions, newest first, each with its sets.
```json
[
  {
    "id": 12,
    "date": "2026-06-17",
    "day_type": "Upper",
    "readiness": 82,
    "notes": null,
    "created_at": "2026-06-17 14:03:11",
    "sets": [
      { "exercise": "DB bench press", "set_index": 1, "weight": 50, "reps": 8 },
      { "exercise": "DB bench press", "set_index": 2, "weight": 50, "reps": 7 }
    ]
  }
]
```

### POST `/api/sessions`
Create a session. Body:
```json
{
  "date": "2026-06-17",
  "day_type": "Upper",
  "readiness": 82,
  "notes": "felt strong",
  "entries": [
    {
      "exercise": "DB bench press",
      "sets": [ { "weight": 50, "reps": 8 }, { "weight": 50, "reps": 7 } ]
    }
  ]
}
```
- `date` and `day_type` are required → 400 if missing.
- Skip empty sets (both `weight` and `reps` null/blank).
- Insert the session, then batch-insert sets with 1-based `set_index` per exercise.
- Response: `201 { "id": <new session id> }`.

### DELETE `/api/sessions/:id`
Deletes the session and its sets. Response: `200 { "ok": true }`.

### GET `/api/export.csv`
Streams a CSV download with `Content-Disposition: attachment; filename="liftlog-YYYY-MM-DD.csv"`.
Columns: `date,day,exercise,set,weight,reps`. One row per set, ordered by date, then session, then exercise, then set_index. Properly escape values containing commas/quotes/newlines.

### GET `/api/export.json`
Streams a pretty-printed JSON download (flat rows: date, day_type, notes, exercise, set_index, weight, reps), same filename convention.

### Routing rule
In the Worker `fetch` handler: if `pathname` does **not** start with `/api/`, return `env.ASSETS.fetch(request)` (serve the app). Otherwise route as above. Wrap all DB logic in try/catch and return `500 { error }` on exceptions; log with `console.error`.

---

## 6. Program data (seed into the frontend)

Define this object in the frontend JS. It drives which exercises render for each day and their target sets/reps. Equipment available: dumbbells, kettlebells, lat pulldown machine, seated row machine, cable machines. **No barbell** — do not substitute barbell movements back in.

```js
const PROGRAM = {
  Upper: [
    { name: "DB bench press",            sets: 4, reps: "6–8" },
    { name: "Single-arm KB row",         sets: 4, reps: "8–10/arm" },
    { name: "KB overhead press",         sets: 3, reps: "8–10" },
    { name: "Lat pulldown",              sets: 3, reps: "10–12" },
    { name: "DB curl",                   sets: 3, reps: "10–12" },
    { name: "Triceps rope pushdown",     sets: 3, reps: "10–12" }
  ],
  Lower: [
    { name: "KB goblet squat",           sets: 4, reps: "8–10" },
    { name: "KB swing",                  sets: 4, reps: "12–15" },
    { name: "DB/KB Romanian deadlift",   sets: 3, reps: "10–12" },
    { name: "Walking lunges",            sets: 3, reps: "12/leg" },
    { name: "Standing calf raise",       sets: 4, reps: "12–15" }
  ],
  Push: [
    { name: "Incline DB press",          sets: 4, reps: "8–10" },
    { name: "KB overhead press",         sets: 4, reps: "6–8" },
    { name: "Cable fly",                 sets: 3, reps: "12–15" },
    { name: "DB/KB lateral raise",       sets: 3, reps: "12–15" },
    { name: "Overhead triceps extension",sets: 3, reps: "10–12" }
  ],
  Pull: [
    { name: "Pull-ups / lat pulldown",   sets: 4, reps: "8–10" },
    { name: "Single-arm KB row",         sets: 3, reps: "10–12/arm" },
    { name: "Seated cable row",          sets: 3, reps: "10–12" },
    { name: "Face pull",                 sets: 3, reps: "15" },
    { name: "DB hammer curl",            sets: 3, reps: "10–12" }
  ],
  Legs: [
    { name: "KB front-racked squat",     sets: 4, reps: "8–10" },
    { name: "KB swing",                  sets: 3, reps: "15" },
    { name: "Bulgarian split squat",     sets: 3, reps: "10/leg" },
    { name: "DB/KB Romanian deadlift",   sets: 3, reps: "10–12" },
    { name: "Seated calf raise",         sets: 4, reps: "15" }
  ]
};
```

Weekly schedule (the user's week starts Friday). Use it to preselect today's day-type, but always let the user override:

| Weekday | `Date.getDay()` | Default |
|---|---|---|
| Friday | 5 | Upper |
| Saturday | 6 | Lower |
| Sunday | 0 | Recovery (no lifting — show a gentle note, still allow logging) |
| Monday | 1 | Push |
| Tuesday | 2 | Pull |
| Wednesday | 3 | Legs |
| Thursday | 4 | Break (no lifting — show a gentle note, still allow logging) |

---

## 7. Frontend behavior

Single-page app, four views switched by a sticky bottom tab bar: **Today · History · Progress · Export**. Mobile-first; must be comfortable one-handed on a phone with large tap targets. On load, fetch `GET /api/sessions` once and keep it in memory; recompute "last time" lookups from it.

### Today (log)
- Header: large day-type name + today's date. Day-type is selectable via chips (Upper/Lower/Push/Pull/Legs), preselected from the schedule table.
- Optional Readiness input (0–100) and a notes field for the session.
- For each exercise in the selected day:
  - Exercise name + target (e.g. `4 × 6–8`).
  - **"Last time" line** — the most recent prior session containing this exercise, summarized as its sets, e.g. `Last: 50×8 · 50×7 · 50×7`. If never done, show `Last: —`.
  - A set list pre-populated with `target sets` empty rows, each with **weight** and **reps** numeric inputs (`inputmode="decimal"` / `"numeric"`). Buttons to add or remove a set.
- **Signature interaction — "beat last time":** as the user fills a set, compare it to the corresponding set from last time. If today's set meets or beats it (higher weight, or equal weight with ≥ reps), visually promote that row from the cool "reference" color to the warm "effort" color. This is the one moment the UI should feel rewarding; keep all other styling quiet.
- A **Save workout** button (active voice). On success: toast `Logged`, refetch sessions, reset the draft. Disable/queue if offline (see §8).

### History
- Reverse-chronological list of sessions: date, day-type, a one-line summary (exercise count and total volume = Σ weight×reps), and Readiness if present.
- Tap to expand full set detail. Each session has a **Delete** action (confirm before calling `DELETE /api/sessions/:id`).

### Progress
- Per-exercise view. A picker lists every exercise that has logged data. For the selected exercise, show its **top set per session over time** (max weight, and reps at that weight) as a compact inline chart (simple SVG line or bars — no chart library) plus a small table of recent sessions. Keep it lightweight; this view is for the monthly review, not real-time.

### Export
- Two buttons linking to `/api/export.csv` and `/api/export.json` (browser handles the download). One line of copy explaining the files can be opened in a spreadsheet or shared with a coach.

### Units
- Default **lb**. *(Optional)* a settings toggle for lb/kg stored in `localStorage`; it only changes the displayed label and is recorded per the user's choice — do not auto-convert historical values.

---

## 8. PWA requirements

- `manifest.webmanifest`: `name` "LiftLog", `short_name` "LiftLog", `display: "standalone"`, `start_url: "/"`, `background_color` and `theme_color` matching the dark theme (see §9), and the 192/512 icons.
- `index.html` `<head>`: link the manifest, set `<meta name="theme-color">`, `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`, and `<link rel="apple-touch-icon" href="/apple-touch-icon.png">` (iOS needs a PNG apple-touch-icon to render a proper home-screen icon).
- `sw.js`: cache the app shell (`/`, `index.html`, icons, manifest) on install for offline launch. **Do not** cache `/api/*` responses.
- **Offline writes (recommended, not strictly v1):** because D1 is server-side, saving requires connectivity. If the network is unavailable on Save, queue the session payload in `localStorage` and flush it to `POST /api/sessions` when back online; show an "offline — will sync" indicator. If this is cut for v1, clearly disable Save while offline with an explanatory message rather than failing silently.

---

## 9. Design direction

Treat this as a gym **scoreboard**, not a generic dashboard. The aesthetic should read as purpose-built equipment, legible on a bright gym floor and at a sweaty arm's length.

- **Palette (dark):** background `#14161A`; surfaces `#1E2128`; hairlines `#2E3340`; primary text `#ECEFF4`; muted text `#8A93A3`; **cool "reference/last-time"** `#34D1C4`; **warm "effort/beat-it"** `#FF7A3C`; reserve a gold `#FFC857` only for an all-time PR. The cool→warm flip is the meaning of the whole app — don't spend these colors on decoration elsewhere.
- **Type:** a condensed display face for big numeric readouts and day-type headers (e.g. *Bebas Neue* via Google Fonts) paired with *Inter* for UI/body. Use tabular figures for weights/reps so columns align. The big weight numbers are the personality of the screen.
- **Restraint everywhere else:** flat surfaces, generous spacing, one accent moment (the beat-last-time flip). Meet a quality floor: responsive to small phones, visible keyboard focus, `prefers-reduced-motion` respected, tap targets ≥ 44px.
- Avoid the generic "dark bg + single acid-green accent" template; the cool/warm dual system above is the intended identity.

---

## 10. Configuration files

`wrangler.jsonc`:
```jsonc
{
  "name": "lift-log",
  "main": "src/index.js",
  "compatibility_date": "2026-06-01",
  "observability": { "enabled": true },
  "assets": { "directory": "./public", "binding": "ASSETS" },
  "d1_databases": [
    { "binding": "DB", "database_name": "lift-log-db" }
  ]
}
```

`package.json` scripts:
```json
{
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "db:local": "wrangler d1 execute lift-log-db --local --file=./schema.sql",
    "db:remote": "wrangler d1 execute lift-log-db --remote --file=./schema.sql"
  }
}
```

---

## 11. Deployment steps

```bash
# 0. Prereqs: Node 18+ and a Cloudflare account.
npm install -g wrangler            # or use npx wrangler ...
wrangler login                     # OAuth in browser

# 1. Create the D1 database (writes database_id into wrangler.jsonc).
wrangler d1 create lift-log-db
#   If the generated config uses a different key, ensure the binding stays "DB".

# 2. Apply the schema to the REMOTE database.
npm run db:remote                  # wrangler d1 execute lift-log-db --remote --file=./schema.sql

# 3. (Optional) Run locally first.
npm run db:local
npm run dev                        # serves the app + API on localhost

# 4. Deploy.
npm run deploy
#   App is live at https://lift-log.<your-subdomain>.workers.dev
```

Note: Wrangler v4 can auto-provision D1 on `wrangler deploy` if the binding has no `database_id`, but creating it explicitly (step 1) is more predictable. Re-run `npm run db:remote` only when the schema changes (statements are idempotent via `IF NOT EXISTS`).

---

## 12. Security

The Worker URL is public; anyone who knows it can read/write the data. For a personal tracker this is usually acceptable, but recommend one of:
- Keep the `workers.dev` URL private and unguessable, **or**
- Add a shared-secret check: store a token via `wrangler secret put APP_TOKEN`, send it from the frontend as an `Authorization` header (persisted in `localStorage` after a one-time prompt), and reject `/api/*` requests that don't match. *(Optional for v1; include if low-cost.)*

No third-party analytics or trackers. No personal data beyond workout numbers.

---

## 13. Acceptance criteria

1. `npm run deploy` produces a working `workers.dev` URL with no manual dashboard steps beyond `wrangler login` and `wrangler d1 create`.
2. Selecting a day shows that day's exercises with correct targets from §6.
3. Each exercise shows last session's sets ("Last: …"), and entering a set that meets/beats it triggers the cool→warm flip.
4. Saving a workout persists it; reloading the page (and reopening on another device) shows it via `GET /api/sessions`.
5. History lists sessions and can delete them; Progress shows per-exercise trend over time.
6. `/api/export.csv` and `/api/export.json` download correct, well-formed files.
7. The app is installable to an iPhone home screen (valid manifest + apple-touch-icon) and launches in standalone mode; the cached shell opens offline.
8. Layout is usable one-handed on a 375px-wide screen; keyboard focus is visible; reduced-motion is respected.

---

## 14. Out of scope / future

- Authentication beyond the optional shared secret.
- Editing a session after saving (v1 supports create + delete only).
- Multiple users, social features, program editing UI.
- Rest timers, plate/weight calculators.
- Direct Fitbit/Google Health integration (Readiness is entered manually for now).
- Full offline-first sync engine (basic queue described in §8 is the ceiling for v1).