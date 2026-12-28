# Filenet — TODO

## Core / Server

### Identity & Crypto

- [x] Ed25519 keypair generation and persistence (Drizzle/SQLite)
- [x] Node ID derivation (SHA-256 of public key)
- [x] Public key HTTP endpoint (`GET /pubkey`) — unauthenticated (removed, see below)
- [x] Remove `GET /pubkey` and `GET /health` — both unauthenticated on the P2P port with zero in-app consumers (confirmed by code search); the WebSocket `hello`/`hello-ack` handshake already delivers and cryptographically proves each peer's public key, so `/pubkey` was never load-bearing. Both endpoints let anyone mass-scan the default port and get a stable `nodeId` for free with a bare `curl`. Removing them collapses the pre-handshake surface to nothing — a scanner still sees the port is open, but can no longer fingerprint a node without actually implementing the WS handshake protocol.
- [x] Sign / verify (Ed25519)
- [x] Ephemeral X25519 ECDH key exchange
- [x] Session key derivation (HKDF)
- [x] AES-256-GCM encrypt / decrypt
- [x] Mutual-auth WebSocket handshake (hello → hello-ack → ready)
- [x] Bun WebSocket server entry point (`server/index.ts`)

### Friends

- [x] Drizzle schema: `Friend` model with `OUTGOING_PENDING` / `INCOMING_PENDING` / `ACCEPTED` / `BLOCKED` statuses
- [x] Drizzle schema: `Settings` model (name, invitePassword, autoAcceptFromAnyone, autoAcceptFromFriendsOfFriends)
- [x] Outbound connection: connect to a peer by address + port, complete handshake as initiator
- [x] Send `friend-request` message over encrypted connection
- [x] Receive and store incoming friend requests (pending state)
- [x] Accept / reject friend request
- [x] Password-based auto-accept (skip confirmation if correct password provided)
- [x] Auto-accept settings: from anyone / password / off
- [x] Persist friend's node ID and public key once connected
- [x] Remove a friend
- [x] Management HTTP API: `GET/POST /api/friends`, `PUT /api/friends/:id`, `DELETE /api/friends/:id`, `GET/PATCH /api/settings`
- [x] Auto-accept from friends-of-friends — `friend-vouch-request` / `friend-vouch-response` protocol; first positive vouch from any accepted connected peer triggers auto-accept
- [x] Fetch peer's public key on first contact — not needed; the handshake already delivers and cryptographically proves the key via Ed25519 signature, making a separate HTTP fetch redundant and weaker

### File Indexing

- [x] Drizzle schema: `SharedFile` model (filename, path, size, SHA-256, mime type, metadata JSON, indexed at)
- [x] Configurable shared folder(s) stored in DB / config
- [x] Directory scanner: walk folders, hash files, upsert index
- [x] Metadata extraction — audio/video (artist, album, track, duration, bitrate, dimensions, container, codec) via music-metadata
- [x] Metadata extraction — images (EXIF), PDFs (title/author/pages), EPUBs, and DOCX files via `exifr`, `pdf-parse`, and `jszip`
- [x] Detect changed files (mtime / size delta before re-hashing)
- [x] Periodic background rescan (configurable interval, default 0/manual-only)
- [x] Manual rescan trigger (API endpoint)
- [x] Scan shared folders immediately when they're (re)configured via Settings/setup, instead of relying on the manual trigger or the periodic interval
- [x] Remove stale index entries for deleted files
- [x] Filesystem watcher (inotify/FSEvents/ReadDirectoryChangesW via `fs.watch`) to detect changes reactively instead of relying on the periodic poll — recursive watching isn't reliable on Linux (inotify has no native recursive mode, so subdirectories would need to be watched individually and re-added as new ones appear), needs debouncing, and still needs an initial full scan on first configure; periodic/manual scanning should stay as a fallback safety net rather than being fully replaced

### Search

- [x] Local search (filename, file type, metadata fields)
- [x] Outbound search: fan out to all connected friends with a search ID + TTL
- [x] Inbound search: execute locally, forward to own friends (minus already-seen search IDs), return results directly to originating node
- [x] Search deduplication (track seen search IDs to prevent cycles)
- [x] Direct result delivery back to the requesting node over an encrypted connection
- [ ] Browse a friend's full shared file index, not just query-matched results — needs a paginated "list files" request/response over the same encrypted connection search already uses

### File Transfers

- [x] Drizzle schema: `Download` model (file hash, chunks, sources, state, progress)
- [x] Chunk-based download protocol (request/serve specific byte ranges; 1 MB chunks, 4 concurrent, 30s timeout)
- [x] Multi-source downloading (same file from multiple peers simultaneously)
- [x] SHA-256 verification of completed chunks and whole file
- [x] Resumable downloads (persist chunk state to DB)
- [x] Pause / resume / cancel download
- [x] Serve file chunks to requesting peers (upload side)
- [x] Transfer stats: speed, remaining time, bytes transferred, source count
- [x] Post-download script execution (run user scripts in order, pass `BunFile` + `TransferStats`)

### Chat

- [x] Drizzle schema: `Conversation` (DM / GROUP) and `Message` models
- [x] One-on-one encrypted messaging over authenticated connection; canonical `dm:{nodeA}:{nodeB}` IDs prevent split-history
- [x] Persist message history indefinitely (delete on user request via `DELETE /api/conversations/:id`)
- [x] Group chat: conversation creation, name propagated to all peers via wire message
- [x] Group chat: fan-out to all accepted connected peers on send
- [x] `ChatMessageSchema` (Zod) validates inbound peer messages; deduplication + atomic transaction
- [x] Online presence: track which friends are currently connected
- [x] Give users a way to initiate DM conversations — "Message" button on each accepted friend's row (Friends page) calls the existing `openDmConversation`/`POST /api/conversations` (`peerNodeId`) and navigates to `/chat?conv=<id>`; `ChatView` selects it once it appears in the polled conversation list and strips the query param
- [ ] `/chat?conv=<id>` deep link gives no feedback if the target conversation never shows up (stale link, or a group the user isn't a member of) — the query param just sits in the URL indefinitely with the normal empty state showing underneath. Flagged in final review of PR for "initiate DM conversations". Low priority: surface a "conversation unavailable" hint instead of silently doing nothing.

### API (management + P2P bridge)

- [x] Management REST API — originally its own process on `127.0.0.1:7735` (localhost-only, no CORS), superseded below
- [x] Management API served in-process by the unified UI server (`server/ui-server.ts`) — replaced the earlier Next.js catch-all proxy now that the UI is a static export
- [x] Settings endpoints: `GET/PATCH /api/settings`
- [x] Search endpoint: `GET /api/search` (local + network)
- [x] Expose remaining endpoints as features are built: friends, transfers, chat, stats

---

## UI (Next.js)

### Shell

- [x] Global layout: sticky navbar + main content area
- [x] Navbar: Home, Search, Chat, Friends, Transfers, Settings links
- [x] Navbar: search field (enter/click → navigate to Search + run query)
- [x] Client-side routing between sections (SPA, no full-page reloads)
- [x] CSS module + global stylesheet scaffolding (variables, resets, base styles)

### Setup Wizard

- [x] First-launch detection (no profile configured → redirect to `/setup`)
- [x] Step 1: Welcome
- [x] Step 2: Display name
- [x] Step 3: Shared folders
- [x] Step 4: Download folder
- [x] Step 5: Auto-accept preferences + invite password
- [x] Progress bar + back/skip/next/finish navigation
- [x] Step: listening port + port-forwarding instructions
- [x] Native folder-browser component (API-backed directory listing) replaces manual path input in shared folders + download folder steps (setup wizard + Settings)

### Home (Dashboard)

- [x] Files shared count + total size
- [x] Friends online / total
- [x] Files downloaded count + total size
- [x] Total bytes downloaded (uploads not tracked — no per-peer upload accounting in current schema)
- [x] Active transfers overview (deferred — needs transfer system)

### Search

- [x] Search form: text input + file-type dropdown (All, Audio, Video, Image, Document, Ebook)
- [x] Trigger search on enter / button click (also auto-runs from navbar)
- [x] Network search always on (removed opt-in toggle — network search is the whole point)
- [x] Results list: filename, size, mime type, source count (local + network merged by sha256)
- [x] Result detail expand: full metadata, hash preview, "on this node" badge
- [x] Download button placeholder (disabled until transfer system exists)
- [x] Live download feedback in search results — after clicking Download, poll `/api/transfers` every 2 s and reflect state in the button: Queued → X% → Done ✓; re-enables on failure/cancel for retry

### Chat

- [x] Split-pane layout (sidebar + thread + composer)
- [x] Left pane: DM list + group list, sorted by most recent activity
- [x] Right pane: message thread, newest at bottom; own messages bubble right
- [x] Message input + send (Enter to send, Shift+Enter for newline)
- [x] Create new group chat via modal (ARIA dialog, Escape to close)
- [x] Delete conversation (with confirmation)
- [x] 500 ms polling loop; scroll-to-bottom only on new messages

### Friends

- [x] Friend list: name, avatar (initials), friendship duration
- [x] Pending incoming requests with accept / reject actions
- [x] Add Friend form: name, address, port, optional password
- [x] Remove friend action (with inline confirmation)
- [x] Friend list: download count and total size from each friend (uploads not tracked)
- [ ] "Browse files" action per friend — view their full shared file list without a search query, reusing the Search results table/detail drawer

### Transfers

- [x] **Overhaul** — Napster-style split pane (downloads top, uploads bottom) with a resizable drag handle between the two panes
- [x] Table-style rows: filename, file size (X of Y), peer name/node, status, speed, inline progress bar, rate, time left
- [x] Upload rows — files currently being served to peers; tracked in-memory, auto-expire after 30 s idle; exposed via `GET /api/uploads`
- [x] Status bar at the bottom: "Concurrent Downloads: N | Concurrent Uploads: N"
- [x] "Clear Finished" button (removes completed/failed rows from both panes)
- [x] Download controls: pause, resume, cancel (in-progress only)
- [x] Cancel confirmation + partial file cleanup
- [x] Manual dismiss of completed downloads
- [x] Completed downloads locked (no cancel — script may have moved file)

### Settings

- [x] Profile details form (name only)
- [x] Shared folders: add / remove paths
- [x] Download folder picker
- [x] Auto-accept toggles + invite password
- [x] Force rescan button
- [x] Listening port field + port-forwarding instructions
- [x] Post-download scripts: add path, reorder, remove

---

## Infrastructure

- [x] Pre-commit hooks: lint + format check (Prettier / ESLint via lint-staged + husky)
- [x] GitHub Actions: run tests on push / PR
- [x] GitHub Actions: release workflow — manual `workflow_dispatch` (`.github/workflows/release.yml`) bumps `package.json`, cuts `CHANGELOG.md`'s `[Unreleased]` section into a versioned one, tags `v#.#.#`, builds all 5 binaries, publishes a GitHub Release; verified end-to-end with a real run (v0.1.1)
- [x] Playwright frontend tests (54 tests across all major views; all API calls mocked via `page.route()`)
- [ ] Improve backend test coverage as features are added
- [x] CHANGELOG (start and maintain)
- [x] README: installation, configuration, running, scripting API docs
- [x] Create necessary files to spin the app up in a Docker container — now serves the static export (`out/`) via the unified Bun server, not `next start` (Docker support later removed, see below)
- [x] Database migrations — Drizzle migrations (`drizzle/migrations/*.sql`) applied automatically at server startup via `applyMigrations()`
- [x] Single-binary distribution (à la Sonarr/Radarr) — Next.js builds via `output: 'export'`; `bun build --compile` packages the app + `out/` + `drizzle/migrations/` for all 5 targets via `bun run build:binaries`
- [x] Auto-update mechanism (detect new release on Github (configurable repo URL in case someone wants to fork it), download, prompt user to restart)
- [x] Notifications (toast or desktop (desktop preferred))
  - [x] Incoming friend requests that need approval — desktop `Notification` API with an in-app toast fallback, persistent count badge on the Friends nav link, `localStorage`-deduped so a request only notifies once (with pruning so a friend re-entering the pending state under the same id notifies again); explicit opt-in via a new "Notifications" section in Settings (browsers require a real click to grant permission)
  - [x] When updates are available/ready to install — desktop notification with toast fallback, fires once per version reaching "ready" (`app/hooks/useUpdateNotifications.ts`)
- [x] Auto-open browser on app start (setting, defaults to true)
- [x] Icon/favicon (use 📁 emoji - for both, pretty sure you can do this with an SVG?) — `app/icon.svg`, an emoji-as-SVG favicon (browser support for `.ico`-only fallback dropped; all modern evergreen browsers support SVG favicons)
- [x] Webmanifest (so people can add it to their desktop/dock/whatever) — `app/manifest.ts`, reuses `icon.svg` as the manifest icon
- [x] Kill off docker stuff — removed `Dockerfile`, `.dockerignore`, `docker-entrypoint.sh`, `docker-compose.yml`, and the Docker install path from the README; single-binary distribution is now the only supported self-hosting path. Also removed the `SHARED_FOLDERS`/`DOWNLOAD_FOLDER` env-var override system (server config, `/api/settings/env`, setup wizard step-skipping, locked-field UI in Settings) since it existed solely to support Docker's volume-mount model
- [x] GitHub "Pages" (light and dark mode, include screenshots, "docs" section for installation, configuration, etc. with screenshot examples) — static site under `site/` (landing page + docs page, no build step), auto light/dark via `prefers-color-scheme`, 10 real app screenshots (5 views × light/dark), deployed via `.github/workflows/pages.yml` on push to master; live at `https://geoffoliver.github.io/filenet/`
- [x] Output the UI URL at startup, alongside the existing Node ID: / P2P port: / UI port: log lines (e.g. UI: http://localhost:<UI_PORT>) — `server/index.ts`
- [x] Derive the API host from window.location instead of hardcoding localhost, so remote access from another machine on the network doesn't break — turned out to be the dev-mode `/api/*` requests (`NEXT_PUBLIC_API_BASE_URL=http://localhost:3000` in `.env.development`), not a websocket; production was already relative/same-origin and unaffected. `app/lib/api.ts`'s `apiUrl` now derives the host from `window.location` at runtime, only the port (`NEXT_PUBLIC_DEV_API_PORT`) is baked in at build time
- [x] "Stream" in search results — `GET /api/search/stream` (SSE) emits local results immediately, then network results batch-by-batch as peers respond, then `done`; `SearchView` renders each as it arrives and shows a "Searching network…" indicator while the stream is open.

---

- [ ] Menu bar / system tray app so there's no terminal window — "Open Filenet" and "Quit" items. macOS needs a `.app` bundle, Windows a build with `--windows-hide-console`, and each needs a small native tray helper; Linux tray support varies by desktop, so keep it optional there. (Data already lives in the per-user folder, which this needs: apps launched by double-click don't start in a useful folder.)

## Cosmetic

- [x] Format numbers (numeraljs or something) -- for example file counts/filesizes on dashboard. — `formatCount` in `app/lib/api.ts` uses the built-in `Intl`/`.toLocaleString('en-US')` rather than pulling in numeral (33.6KB, unmaintained since 2022) for what's just thousands-separator grouping; wired into the Home dashboard's shared-files/downloads counts
- [x] Settings page is getting long. Split it up into tabs or a left nav/right content UI. — `app/(shell)/settings/SettingsView.tsx` now uses a WAI-ARIA tabbed layout (roving tabindex, arrow-key nav), one tab per section; sections with unsaved drafts (Profile, Friends & Privacy, Files, Networking, Startup, Updates) track a dirty baseline and show a dot on their tab plus a `beforeunload` warning until saved
- [x] Add instructions to docs for how to remove quarantine from files on MacOS (and whatever the equivalent is on Windows if it even exists). — `site/docs.html`, new "Removing the quarantine flag" section under Installation covering macOS `xattr -d com.apple.quarantine` and Windows' Mark-of-the-Web/`Unblock-File` equivalent
- [x] Improve search results UI
  - [x] Sortable table of results (filename, filetype, filesize, total sources (etc?)) — `SearchView.tsx` now renders a `<table>`; Name/Type/Size/Sources columns sort ascending/descending on header click (default: Sources descending), plus a type-aware Details column (duration/dimensions/page count)
  - [x] Items can be downloaded individually (with a "Download" button/link) or multi-selected and bulk downloaded — per-row checkboxes (disabled when a result has no direct sources) plus a "Download All" bulk-action toolbar; full metadata moved to a new slide-in `ResultInfoDrawer`
- [x] Search results: consolidate per-row download polling — each `ResultRow` runs its own independent `getTransfers()` poll every 2s while its download is active (pre-existing pattern, not new to the table rework), so bulk-downloading N files fires N concurrent identical `GET /api/transfers` requests every 2s. Flagged by Copilot review on PR #39. Not a real problem at this app's actual scale (self-hosted, single user), but worth hoisting into one shared poll in `SearchView` fanned out by `sha256` if it ever becomes one.
- [x] Match Github pages branding (colors, fonts) to app — `site/style.css` now uses the app's exact tokens (blue `#3b82f6` primary, neutral gray/white surfaces, Geist Sans/Mono) instead of its own orange/teal/cream/IBM-Plex-Mono look; wordmark changed to match the app's "File"+blue-"net" treatment. Also brought `site/docs.html` back in sync with `README.md` (it had drifted): fixed the standalone-executable bundle description (missing the `server/` folder), added the env-var, fuller auto-update, and Security sections that existed in the README but not the docs site.
