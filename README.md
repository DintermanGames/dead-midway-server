# dead-midway-server (v0.8.5)

Small Node.js server for **Dead Midway**:
- WebSocket relay for online co-op / PvP rooms (2-4 players; the host's game runs the simulation) and **Quick Match** (random-player queue). Invite codes work as before, and v0.7.x clients keep working.
- HTTP API under `/api/v1`: guest accounts + recovery codes, cloud saves (revision checked, `409` on conflict), Daily/Weekly Challenge leaderboards, self-hosted anonymous analytics and an admin summary.
- **v0.8.5 friends + presence**: every account gets a 6-character friend code; `GET /api/v1/friends`, `POST /api/v1/friends/add|respond|remove`, `POST /api/v1/profile` (display name + achievement count). A client authenticates a WebSocket with `{t:'hello', id, token}` and its friends see it as online / in a lobby (with the joinable room code) / in a match / playing solo / offline. Co-op sockets send the presence key (`pk`) on create/join so the server itself knows who is in which room. The only player-to-player message is a fixed-format co-op invite (`{t:'invite', to}`), friends only, rate-limited (15 s per friend, 12/min). Friend requests are limited to 20/hour per account (failed code guesses count) and 40/hour per IP; 100 friends max, 30 pending outgoing. Payloads never contain account ids, IPs, emails or recovery codes.
- Friends are stored in the same store as accounts: Postgres tables `dm_friends`, `dm_freq` + columns `dm_accounts.fcode`, `dm_accounts.prof` (created automatically on start), or the memory store (lost on restart, like cloud saves).

Run: `node server.mjs` (Node 18+). The only dependency, `pg`, is committed in `node_modules/` because the Render service has no build step.

Environment variables:
- `PORT` - listen port (Render sets this)
- `STATIC_DIR` - set to `none` for relay/API only
- `ALLOWED_ORIGINS` - comma list of web origins allowed to connect (`https://localhost` = the Android app)
- `MAX_CLIENTS` (default 400), `MAX_ROOMS` (default 150)
- `DATABASE_URL` - Postgres connection string (Render: the database's **Internal Database URL**). Unset = in-memory store (lost on restart/sleep; clients re-upload their saves automatically). If set but unreachable, the server falls back to memory and `/healthz` shows `store: "memory (postgres unavailable)"`.
- `DATA_DIR` - optional folder for a JSON snapshot of the in-memory store (only useful with a persistent disk)
- `ADMIN_KEY` - enables `GET /api/v1/analytics/summary` and `POST /api/v1/admin/delete` (header `X-Admin-Key`). Unset = those return 404.
- `API_RATE_PER_MIN` (default 600 per IP)

Health check: `/healthz` (shows version, rooms, clients, queue, online (presence accounts), store) - WebSocket endpoint: `/ws`
