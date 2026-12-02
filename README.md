# WMATA Operator Dashboard

A real-time and historical operations dashboard for the Washington Metropolitan Area Transit Authority (WMATA) rail and bus systems. Built on the MEAN stack and fully containerized with Docker.

---

## Features

### Navigation

Two top-level views are served as separate Angular routes, accessible from the persistent navigation bar:

| Route | View |
|---|---|
| `/rail` | Rail Dashboard — all rail panels |
| `/bus` | Bus Map — full-page live bus network map |

An **Ask the Dashboard** button in the nav bar opens the AI assistant panel (see below). The button is hidden automatically when the assistant is not configured.

An **Alerts** badge appears next to it whenever alerts are open, showing the count and colored by the highest open severity. Clicking it opens the Alerts panel (see [Alerts](#alerts)). The badge is hidden when nothing is open or alerting is disabled.

---

### Rail Dashboard (`/rail`)

All rail panels auto-refresh every 30 seconds.

**Rail Map**
- Full-screen Leaflet map showing live train positions on their actual track geometry
- Each line rendered as a color-coded polyline (RD / BL / YL / OR / GR / SV)
- Trains shown as directional markers; pulsing amber ring on incident-affected segments
- Station markers show name, served lines, and active incident summaries in popups
- Layer controls to toggle trains, stations, and incidents independently

**Rail Incidents**
- Active service disruptions with affected lines and descriptions

**Train Positions**
- Live positions for all revenue trains, filterable by line

**Station Monitor**
- Next-train arrival predictions for any of the 97 system stations

**Elevator & Escalator Outages**
- Active elevator and escalator outages with unit type, station, location description, and estimated return to service

**Schedule Adherence**
- Per-train deviation from expected even-distribution headways
- Network-wide and per-line summary bar with on-time / minor / significant breakdown
- Sortable deviation table

**Schedule Adherence — Historical Mode**

Toggled directly on the adherence panel without affecting other panels:
- Presets: Last 3 hours, 24 hours, 7 days, or custom date range
- Stacked area chart (Chart.js) showing on-time / minor / significant percentages over time, bucketed automatically (5 min / 30 min / 3 h depending on range)
- Summary stats: average on-time %, worst period, best period
- Drill-down table: click any chart point to load the nearest full snapshot and inspect individual train deviations
- Line filter shared with live view, preserved across mode switches

**Historical View**
- Date-range fetch for Rail Incidents and Elevator/Escalator Outages
- Bar chart of record density per snapshot
- Step-through replay at 1.5 s/snapshot

---

### Bus Map (`/bus`)

Full-page Leaflet map of the live WMATA bus network, lazily loaded as a separate Angular chunk.

- **Live bus positions** — all active vehicles plotted, colored deterministically by route
- **Marker clustering** — `Leaflet.markercluster` groups nearby buses at lower zoom levels; clusters show vehicle count and expand on click
- **Route polylines** — shape geometry for each active route (both directions), fetched lazily and cached server-side for 1 hour per route
- **Bus stops** — shown as small circle markers at zoom ≥ 14; hidden at lower zoom to reduce visual clutter
- **Incident highlights** — buses on routes with active incidents get an amber pulse ring; affected route polylines are drawn in amber
- **Route search** — type a route ID or headsign to filter markers and polylines to that route only; clear button resets the view
- **Incident sidebar** — scrollable list of all active bus incidents with affected route chips, incident type, and description; click an incident to pan the map to its first affected bus and highlight the sidebar entry
- **Bidirectional sync** — clicking a bus popup's "Show incidents" button scrolls and highlights the matching sidebar entry
- **30-second auto-refresh** — positions, incidents, and shapes refresh automatically

---

### Ask the Dashboard (AI Assistant)

A slide-out chat panel that lets operators ask plain-English questions about live and historical WMATA data and receive answers from a large language model.

**How it works**
1. The backend runs an agentic tool-calling loop (up to 5 iterations) against your configured LLM provider.
2. The LLM selects from 10 read-only data tools to answer each question; tool calls run in parallel.
3. The final answer is returned as rendered markdown in the panel.
4. If the answer references a specific line, station, or bus route the map is updated automatically — no manual navigation required.

**Available tools**

| Tool | What it does |
|---|---|
| `find_station` | Fuzzy-match a station name to its WMATA code; required before `get_next_trains` |
| `get_rail_incidents` | Live active incidents or historical aggregates |
| `get_train_positions` | Most recent adherence snapshot, optionally filtered by line |
| `get_next_trains` | Live next-arrival predictions for a station |
| `get_elevator_outages` | Live outages or historical outage records with ADA-concern flagging |
| `get_schedule_adherence` | Live, point-in-time snapshot, or multi-day historical summary |
| `get_bus_incidents` | Historical bus incident aggregates by route |
| `get_bus_positions` | Live bus positions — fleet summary or per-route vehicles |
| `get_bus_schedule_adherence` | Live or historical Metrobus schedule adherence (GTFS-RT) |
| `get_alerts` | Open or recently resolved dashboard alerts, filterable by mode and severity — used for "anything wrong right now?" |

**Map integration**

When the LLM references a specific line, station, or bus route it emits a `show_on_map` action. The Angular `MapCommandService` receives the action and drives the Leaflet map directly:

| Action | Effect |
|---|---|
| `focus_line` | Selects and highlights the rail line |
| `focus_station` | Pans the rail map to the station and opens its popup |
| `focus_route` | Filters the bus map to that route |

The bus map is a lazy-loaded chunk; any `focus_route` action that arrives before it finishes loading is queued and applied automatically once it is ready.

**Provider support**

The assistant is provider-agnostic. Configure any of the following via environment variables:

| Provider | `LLM_PROVIDER` value |
|---|---|
| Anthropic (Claude) | `anthropic` |
| OpenAI | `openai` |
| Google Gemini | `gemini` |
| Ollama / any OpenAI-compatible API | `openai-compatible` |

Set `ASSISTANT_ENABLED=false` to disable the feature without removing the environment variables. The server always starts regardless of assistant configuration.

**Rate limiting**

`POST /api/assistant/chat` is rate-limited to 10 requests per minute per IP. The API key is never sent to the browser; `/api/assistant/config` returns only `{ enabled, provider, model }`.

---

### MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server exposing live WMATA data as tools for AI clients (Claude Code, Claude Desktop, MCP Inspector). Accessible at `/mcp` via the nginx reverse proxy.

**Nine tools:**

| Tool | What it does |
|---|---|
| `next_arrivals` | Next-train arrival predictions for a station code |
| `line_status` | Active rail incidents filtered by line |
| `accessibility_status` | Active elevator and escalator outages |
| `service_history` | Historical schedule-adherence summaries; `method=schedule` returns GTFS-RT-based schedule adherence history (requires `GTFS_RAIL_TRIP_UPDATES=true`) |
| `live_trains` | Current train positions with station-relative location, destination, and `scheduleDelay` (seconds late/early, null if GTFS-RT disabled) |
| `bus_positions` | Current bus positions — route summary or filtered list with coordinates and deviation |
| `schedule_adherence` | Live GTFS-RT schedule adherence: on-time %, per-line breakdown, top 10 most-delayed trains. Requires `GTFS_RAIL_SCHEDULE=true` and `GTFS_RAIL_TRIP_UPDATES=true` |
| `bus_schedule_adherence` | Live Metrobus schedule adherence (GTFS-RT): on-time %, per-route breakdown. Requires `GTFS_BUS_TRIP_UPDATES=true` |
| `active_alerts` | Open dashboard alerts (severity, mode, scope, title, age). Requires `ALERTS_ENABLED=true` |

**Security:** Every request requires `Authorization: Bearer <MCP_AUTH_TOKEN>`. The server refuses to start in HTTP mode without a token.

**Connecting:**

```bash
# Claude Code
claude mcp add --transport http wmata http://localhost:4200/mcp \
  --header "Authorization: Bearer <token>"

# MCP Inspector
# URL: http://localhost:4200/mcp  — add Authorization header in the UI

# Claude Desktop (claude_desktop_config.json)
# "mcpServers": { "wmata": { "url": "http://localhost:4200/mcp",
#   "headers": { "Authorization": "Bearer <token>" } } }
```

---

### Background Poller

Every 30 seconds the server fetches rail incidents, train positions, elevator outages, bus positions, and bus incidents from the WMATA API and persists each as a timestamped snapshot in MongoDB. Schedule adherence is computed from live train positions each cycle and stored with pre-aggregated per-line summaries.

---

### Alerts

Turns conditions the poller already sees into alerts that open, update and resolve, appear in the dashboard, and optionally notify Slack or a webhook. Enable with `ALERTS_ENABLED=true` (off by default).

**Engine** (`server/src/lib/alerts/engine.js`) — runs at the end of every poller cycle inside its own `try/catch`, so an alert failure never affects polling. Rules are plain functions `(context) => findings[]`; each finding is `{ dedupeKey?, type, mode, scope, severity, title, message, details }`. The default `dedupeKey` is `type:scope.kind:scope.id`.

- **Hysteresis** — an alert opens only after its condition is seen in `openAfter` consecutive evaluations (default 2) and resolves only after `resolveAfter` consecutive clear evaluations (default 3). A single clear cycle breaks a pending streak.
- **Updates** — while open, every cycle updates `lastSeenAt`, `count`, `severity`, `message` and `details`. Severity can escalate (notifies) or de-escalate (silent); `peakSeverity` remembers the highest.
- **One open alert per `dedupeKey`** — enforced by a partial unique index in MongoDB, so even concurrent writers can't create duplicates.
- **Suppression** — a rule can declare `requires: ['railFeedFresh', 'railScheduleHealthy', …]`. If a required health check fails, the rule isn't evaluated and its open alerts stay exactly as they are (not resolved). Available checks: `railFeedFresh`, `busFeedFresh`, `railTripUpdatesFresh`, `busTripUpdatesFresh`, `railScheduleHealthy`, `busScheduleHealthy`.
- **Isolation** — a rule that throws is logged and treated as suppressed for that cycle; other rules still run. Overlapping cycles are skipped.
- **Restart safety** — hysteresis counters live in memory; open alerts are re-read from MongoDB on startup and every cycle, so a restart updates existing alerts instead of reopening them.
- **Retention** — resolved alerts expire after `ALERT_RETENTION_DAYS` (TTL on `resolvedAt`); open alerts never expire.

**Rules so far**

| Rule | Severity | Condition |
|---|---|---|
| `system.feed_stale` | warning | One alert per enabled feed (legacy train positions, rail/bus GTFS-RT trip updates, rail/bus GTFS-RT vehicle positions) whose latest data is older than `ALERT_FEED_STALE_SEC` (default 180 s), during service hours only (5 AM – 1 AM ET, DST-safe). Uses the feed header timestamp when available. |

Rail rules (Step 2) and bus rules (Step 3) plug into the same engine via `server/src/lib/alerts/rules/index.js`.

**Notifications** (`server/src/lib/alerts/notify.js`) — on open, escalate and resolve:

- `ALERTS_SLACK_WEBHOOK_URL` — Slack incoming-webhook message with event, severity, title, scope, short message and a dashboard link (`ALERTS_DASHBOARD_URL`).
- `ALERTS_WEBHOOK_URL` — generic JSON `POST` of `{ event, alert }`.
- Only alerts at or above `ALERTS_NOTIFY_MIN_SEVERITY` (default `warning`) notify; resolves are judged by the alert's peak severity.
- Fire-and-forget with up to 3 attempts (1 s, 2 s backoff + jitter); failures are logged once per alert and channel.
- **Batching** — a rule may declare a `batchKey`; its events are collected for `ALERTS_BATCH_WINDOW_SEC` (default 60) and sent as one digest (`{ event: 'digest', batchKey, items }` for the webhook).

**Dashboard** — the nav-bar badge polls `/api/alerts/summary` every 30 s. The Alerts slide-out has **Open** and **Recent** (resolved in the last 24 h) tabs, rail/bus/system and severity filters, the age of each alert, and expandable details. Line, station and route alerts have a **Show on map** button that switches to `/rail` or `/bus` as needed and focuses the map.

**Assistant & MCP** — the assistant's `get_alerts` tool and the MCP `active_alerts` tool both read the same data (`/api/alerts`), so "anything wrong right now?" is answered from open alerts first.

---

## Stack

| Layer | Technology |
|---|---|
| Frontend | Angular 21 (standalone components), Chart.js, Leaflet, Leaflet.markercluster, marked |
| Backend | Node.js, Express, express-rate-limit |
| Database | MongoDB (Mongoose) |
| Background jobs | node-cron |
| MCP SDK | @modelcontextprotocol/sdk — Streamable HTTP transport |
| Container | Docker + Docker Compose, Nginx |

---

## Prerequisites

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (recommended)
- OR Node.js 20+ and a running MongoDB instance for local dev
- A WMATA API key — register free at [developer.wmata.com](https://developer.wmata.com)
- *(Optional)* An LLM API key or a local [Ollama](https://ollama.com) instance for the AI assistant

---

## Quick Start (Docker)

```bash
# 1. Clone the repo
git clone <repo-url>
cd wmta_dashboard

# 2. Create the root .env file
cp .env.example .env
# Fill in WMATA_API_KEY and (optionally) LLM_* variables

# 3. Build and start all services
docker compose up --build
```

The app will be available at **http://localhost:4200**.

Startup order is enforced by healthchecks: MongoDB must be ready before the API starts, and the API must pass `GET /health` before Nginx starts serving the frontend.

---

## Testing

| Suite  | Command                                | Runner                     |
|--------|----------------------------------------|----------------------------|
| Server | `cd server && npm test`                | Jest 29, mongodb-memory-server |
| MCP    | `cd mcp && npm test`                   | Jest 29 + ts-jest (ESM)    |
| Client | `cd client && npm test`                | Vitest 5 + jsdom, zoneless Angular |

CI runs all three suites plus `ng build` and `mcp build` on every PR and push to `main`.

---

## Local Development (without Docker)

### Backend

```bash
cd server
cp .env.example .env        # set WMATA_API_KEY and MONGODB_URI
npm install
npm run dev                  # nodemon with hot-reload on :3000
```

### Frontend

```bash
cd client
npm install
node node_modules/@angular/cli/bin/ng.js serve
# Proxies /api/* to http://localhost:3000 via proxy.conf.json
```

App available at **http://localhost:4200**.

### MCP Server

```bash
cd mcp
npm install
npm run build   # dist/ is gitignored — must build after clone

# HTTP mode (requires token)
MCP_AUTH_TOKEN=test node dist/index.js

# stdio mode (for Claude Code CLI attachment)
MCP_TRANSPORT=stdio node dist/index.js
```

---

## Environment Variables

### Required

| Variable | Description | Default |
|---|---|---|
| `WMATA_API_KEY` | WMATA developer API key | — |
| `MONGODB_URI` | MongoDB connection string | `mongodb://localhost:27017/wmata_dashboard` |
| `PORT` | Express listen port | `3000` |

### AI Assistant (optional)

| Variable | Description | Default |
|---|---|---|
| `LLM_PROVIDER` | `anthropic`, `openai`, `gemini`, or `openai-compatible` | — |
| `LLM_MODEL` | Model name (e.g. `claude-sonnet-4-6`, `gpt-4o`, `qwen3:8b`) | — |
| `LLM_API_KEY` | API key for the chosen provider; leave blank for local servers | — |
| `LLM_BASE_URL` | Base URL override; required for `openai-compatible` (e.g. `http://localhost:11434`) | — |
| `LLM_MAX_TOKENS` | Maximum tokens in the LLM response | `1024` |
| `LLM_TIMEOUT_MS` | Per-request LLM timeout in milliseconds | `30000` |
| `ASSISTANT_ENABLED` | Set to `false` to explicitly disable the assistant | enabled when `LLM_PROVIDER` + `LLM_MODEL` are set |

### MCP Server

| Variable | Description | Default |
|---|---|---|
| `MCP_AUTH_TOKEN` | Bearer token for HTTP transport — **required**, no default | — |
| `MCP_PORT` | Port the MCP server listens on inside Docker | `3001` |
| `MCP_TRANSPORT` | `http` (Docker default) or `stdio` (local CLI) | `http` |
| `MCP_ALLOWED_ORIGINS` | Comma-separated allowed `Origin` values for browser clients; empty = allow all | — |

### Data Retention

| Variable | Description | Default |
|---|---|---|
| `SNAPSHOT_RETENTION_DAYS` | Days to retain rail incidents, train positions, adherence snapshots, and elevator outage records. Change requires server restart. | `90` |

### Alerts (optional)

See [Alerts](#alerts) for how the engine works.

| Variable | Description | Default |
|---|---|---|
| `ALERTS_ENABLED` | Set to `true` to run the alert engine after each poller cycle. When off, `/api/alerts*` returns 503 and the badge is hidden. | `false` |
| `ALERT_FEED_STALE_SEC` | Age (seconds) after which a feed counts as stale for `system.feed_stale` and the `*FeedFresh` health checks | `180` |
| `ALERT_RETENTION_DAYS` | Days to keep resolved alerts (TTL on `resolvedAt`). Open alerts never expire. | `90` |
| `ALERTS_SLACK_WEBHOOK_URL` | Slack incoming-webhook URL for open / escalate / resolve messages | — |
| `ALERTS_WEBHOOK_URL` | Generic webhook; receives a JSON `POST` of `{ event, alert }` | — |
| `ALERTS_NOTIFY_MIN_SEVERITY` | Lowest severity that notifies: `info`, `warning` or `critical` | `warning` |
| `ALERTS_DASHBOARD_URL` | Dashboard link included in Slack messages | — |
| `ALERTS_BATCH_WINDOW_SEC` | Digest window for rules that declare a `batchKey`; `0` sends immediately | `60` |

### GTFS-RT Occupancy (optional)

| Variable | Description | Default |
|---|---|---|
| `GTFS_RAIL_OCCUPANCY` | Set to `true` to fetch and store rail vehicle occupancy from the WMATA GTFS-RT feed | `false` |
| `GTFS_BUS_OCCUPANCY` | Set to `true` to fetch and store bus vehicle occupancy from the WMATA GTFS-RT feed | `false` |

> **Note (October 2026):** WMATA's production bus GTFS-RT feed returns `occupancy_status = 7`
> (NO_DATA_AVAILABLE) for all vehicles. Bus crowding will show as `null` until WMATA populates
> the field. Use `node server/scripts/probeOccupancy.js bus` to check current feed status.

### GTFS Static Bus Schedule (optional)

Loads the WMATA bus GTFS static timetable into MongoDB at startup and at 3:30 AM ET daily (staggered 30 minutes after the rail reload at 3:00 AM).

| Variable | Description | Default |
|---|---|---|
| `GTFS_BUS_SCHEDULE` | Set to `true` to load the bus static timetable on startup | `false` |
| `GTFS_BUS_SCHEDULE_FORCE_RELOAD` | Bypass hash check and reload even if the feed is unchanged | `false` |

**Why timepoints only?** WMATA measures bus on-time performance at timepoints (scheduled timing points), not at every stop. The feed ships a pre-filtered `timepoint_times.txt` (~680 K rows) alongside the full `stop_times.txt` (~4.2 M rows). The loader uses `timepoint_times.txt` to keep MongoDB load time and collection size manageable.

**Expected footprint:** ~350 MB additional MongoDB storage, ~45 s load time, ~300 MB peak RSS during ingest.

### GTFS-RT Trip Updates — Schedule Adherence (optional)

Requires `GTFS_RAIL_SCHEDULE=true` (static timetable must be loaded first).

| Variable | Description | Default |
|---|---|---|
| `GTFS_RAIL_TRIP_UPDATES` | Fetch WMATA TripUpdates every 30 s and persist `ScheduleAdherenceSnapshot` records | `false` |
| `SCHEDULE_EARLY_SEC` | Threshold (seconds) below which a train is classified *Early* | `60` (−60 s) |
| `SCHEDULE_ONTIME_SEC` | Upper bound (seconds) for *On Time* classification | `120` |
| `SCHEDULE_MINOR_SEC` | Upper bound (seconds) for *Minor Delay* classification | `300` |

When `GTFS_RAIL_TRIP_UPDATES=true` the Schedule Adherence panel in the UI shows a **Headway \| Schedule** toggle once the feed produces data. Canceled, unscheduled, and added trips are counted separately and displayed below the summary bar.

> **Troubleshooting — `MONGODB_URI` not picked up in Docker:**
> Shell environment variables override `.env` file values. If `MONGODB_URI` is set in your shell it
> will shadow the `.env` entry. To verify what Docker Compose will use, run:
> ```
> docker compose config | Select-String MONGODB_URI
> ```
> Unset the shell variable (`unset MONGODB_URI` / remove from your profile) to let the `.env` value take effect.

**Example — Ollama (local):**
```env
LLM_PROVIDER=openai-compatible
LLM_MODEL=qwen3:8b
LLM_BASE_URL=http://localhost:11434
LLM_TIMEOUT_MS=60000
```

**Example — Anthropic:**
```env
LLM_PROVIDER=anthropic
LLM_MODEL=claude-sonnet-4-6
LLM_API_KEY=sk-ant-...
```

**Local dev:** set in `server/.env`
**Docker:** set in `.env` at the project root (read by `docker-compose.yml`)

> When running in Docker, `MONGODB_URI` must use the service name: `mongodb://mongo:27017/wmata_dashboard`
> When running Ollama on the host machine with Docker, use `LLM_BASE_URL=http://host.docker.internal:11434`

---

## Docker Commands

```bash
# Start all services (build if needed)
docker compose up --build

# Rebuild a single service
docker compose build api

# Stop and remove containers (keeps database volume)
docker compose down

# Stop and wipe the database
docker compose down -v
```

**Exposed ports:**

| Service | Host port | Notes |
|---|---|---|
| Angular (Nginx) | 4200 | Also proxies `/api` and `/mcp` |
| Express API | — | Internal only (Docker network) |
| MCP Server | — | Internal only; access via nginx `/mcp` |

---

## Project Structure

```
wmta_dashboard/
├── docker-compose.yml
├── .env.example
├── mcp/
│   ├── Dockerfile
│   └── src/
│       ├── index.ts                  # Entry: MCP_TRANSPORT switch (http / stdio)
│       ├── server/
│       │   └── http.ts               # node:http server; auth, origin, rate-limit, /mcp
│       └── tools/
│           ├── index.ts              # registerAllTools() aggregator
│           ├── next_arrivals.ts      # Next-train predictions
│           ├── line_status.ts        # Rail incidents by line
│           ├── accessibility_status.ts # Elevator/escalator outages
│           ├── service_history.ts    # Historical adherence summaries
│           ├── live_trains.ts        # Live train positions with enriched location
│           └── bus_positions.ts      # Current bus positions by route
├── server/
│   ├── Dockerfile
│   ├── scripts/
│   │   └── probeOccupancy.js         # One-shot GTFS-RT occupancy probe; usage: node server/scripts/probeOccupancy.js [rail|bus]
│   └── src/
│       ├── index.js                  # Express entry point, /health endpoint
│       ├── middleware/
│       │   └── wmata.js              # Axios client (base URL + API key)
│       ├── jobs/
│       │   └── poller.js             # node-cron 30 s job; adherence computation
│       ├── models/
│       │   ├── Incident.js
│       │   ├── TrainPosition.js
│       │   ├── ElevatorOutage.js
│       │   ├── AdherenceSnapshot.js
│       │   ├── BusPosition.js        # TTL: 24 hours
│       │   └── BusIncident.js        # TTL: 24 hours
│       ├── assistant/
│       │   ├── config.js             # LLM env var parsing; returns null if disabled
│       │   ├── agentLoop.js          # Tool-calling loop (MAX_ITER=5)
│       │   ├── tools.js              # TOOL_DEFINITIONS (8 tools incl. show_on_map)
│       │   ├── providers/
│       │   │   ├── anthropic.js
│       │   │   ├── openai.js
│       │   │   ├── gemini.js
│       │   │   ├── openai-compatible.js
│       │   │   └── index.js          # getAdapter(config) factory
│       │   └── toolHandlers/
│       │       ├── findStation.js
│       │       ├── getRailIncidents.js
│       │       ├── getTrainPositions.js
│       │       ├── getNextTrains.js
│       │       ├── getElevatorOutages.js
│       │       ├── getScheduleAdherence.js
│       │       └── getBusIncidents.js
│       └── routes/
│           ├── incidents.js          # /live + /history
│           ├── trains.js             # /live + /history
│           ├── elevators.js          # /live + /history
│           ├── predictions.js        # live station arrivals (no persistence)
│           ├── adherence.js          # /live + /history + /snapshot
│           ├── outages.js            # /live + /history (structured detail)
│           ├── map.js                # /api/map: trains + stations + incidents + polylines
│           ├── bus.js                # /map + /history/positions + /history/incidents
│           └── assistant.js          # GET /config + POST /chat (rate limited)
└── client/
    ├── Dockerfile
    ├── nginx.conf                    # SPA routing; 120 s proxy timeout; SSE headers
    ├── proxy.conf.json               # dev proxy: /api → :3000
    └── src/app/
        ├── app.routes.ts             # /rail (eager) + /bus (lazy-loaded chunk)
        ├── services/
        │   ├── wmata.service.ts      # all HTTP calls, relative /api base
        │   ├── assistant.service.ts  # panelOpen signal, getConfig(), chat()
        │   └── map-command.service.ts# Subject<MapAction>; pending bus action slot
        └── components/
            ├── nav-bar/              # RouterLink nav; Ask Dashboard toggle button
            ├── dashboard/            # /rail grid shell
            ├── map-panel/            # rail Leaflet map; focus_line / focus_station handler
            ├── incidents-panel/
            ├── train-positions-panel/
            ├── station-monitor/
            ├── adherence-panel/      # live + self-contained historical with chart
            ├── outage-panel/
            ├── historical-view/      # incidents & elevator history with replay
            ├── bus-map/              # /bus lazy chunk; focus_route handler
            └── assistant-panel/      # slide-out AI chat drawer
```

---

## Schedule Adherence Algorithm

WMATA does not publish scheduled train times. Adherence is computed using an **even-distribution headway model**:

1. For each line + direction, retrieve the ordered circuit sequence from the WMATA Standard Routes endpoint (cached 10 minutes in-process).
2. Sort active revenue trains by their current circuit sequence number.
3. Compute the ideal position for each train assuming uniform spacing: `expectedSeq = routeLength / (n + 1) × (i + 1)`.
4. Measure deviation: `|currentSeq − expectedSeq|`.
5. Classify against the headway: ≤ 10% = **on-time**, ≤ 25% = **minor**, > 25% = **significant**.

Each 30-second snapshot stores per-train detail plus pre-aggregated network and per-line summaries, so historical queries can return summary data without re-scanning the trains array.

---

## API Reference

### Health

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Liveness check |

### Rail

| Method | Path | Description |
|---|---|---|
| GET | `/api/incidents/live` | Active rail incidents (WMATA pass-through) |
| GET | `/api/incidents/history?from=&to=` | Historical incident snapshots |
| GET | `/api/trains/live` | Live train positions |
| GET | `/api/trains/history?from=&to=&line=` | Historical train position snapshots |
| GET | `/api/trains/located?line=` | Latest snapshot enriched with station-relative location and destination name; `line` optional (RD/BL/OR/GR/YL/SV) |
| GET | `/api/elevators/live` | Active elevator/escalator outages |
| GET | `/api/elevators/history?from=&to=` | Historical outage snapshots |
| GET | `/api/predictions/:stationCode` | Next-train predictions for a station |
| GET | `/api/adherence/live` | Most recent adherence snapshot (full detail) |
| GET | `/api/adherence/history?from=&to=&line=` | Historical adherence summaries |
| GET | `/api/adherence/snapshot?at=` | Full snapshot nearest to a given timestamp |
| GET | `/api/adherence/summary?method=headway\|schedule&mode=live\|history\|snapshot&line=&days=` | Unified adherence summary; `method=schedule` requires `GTFS_RAIL_TRIP_UPDATES=true` |
| GET | `/api/outages` | Live elevator/escalator outages (structured detail) |
| GET | `/api/outages/history?from=&to=` | Historical outage records + per-day breakdown |
| GET | `/api/map` | Train positions + stations + incidents + line polylines |

### Bus

| Method | Path | Description |
|---|---|---|
| GET | `/api/bus/map` | Live positions, route list, stops, incidents, and route shapes for all active routes |
| GET | `/api/bus/positions?route_id=` | Latest snapshot: filtered bus list (up to 50) with route_id, or top-20 route summary without |
| GET | `/api/bus/history/positions?from=&to=` | Historical bus position snapshots (max 5000) |
| GET | `/api/bus/history/incidents?from=&to=` | Historical bus incident snapshots (max 5000) |

### Alerts

All return 503 when `ALERTS_ENABLED` is off.

| Method | Path | Description |
|---|---|---|
| GET | `/api/alerts?status=open\|resolved&mode=rail\|bus\|system&severity=&from=&to=&page=&limit=` | Alerts, newest first, paginated (`limit` default 50, max 200) → `{ alerts, page, limit, total }`. `from`/`to` match alerts active at any point in the range. |
| GET | `/api/alerts/summary` | Open counts → `{ asOf, total, highestSeverity, byMode: { rail\|bus\|system: { info, warning, critical, total } } }` |
| GET | `/api/alerts/:id` | One alert (400 bad id, 404 unknown) |

### Assistant

| Method | Path | Description |
|---|---|---|
| GET | `/api/assistant/config` | Returns `{ enabled, provider, model }` — no secrets |
| POST | `/api/assistant/chat` | `{ question, history }` → `{ reply, tools_used, map_actions }` (10 req/min per IP) |
