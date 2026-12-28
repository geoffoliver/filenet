# Filenet

A self-hosted, peer-to-peer file sharing and chat application. Users maintain a list of friends and connect to them directly — no central server. All communication (chat, searches, file transfers) happens over encrypted WebSockets.

**[Website & docs →](https://geoffoliver.github.io/filenet/)**

## Features

- **Friends** — add friends by address/port with optional invite passwords; auto-accept rules
- **File indexing** — scans shared folders, extracts metadata (audio/video), periodic background rescans
- **Search** — searches your entire network; results flow directly back from each node
- **File transfers** — chunk-based multi-source downloads (BitTorrent-style), resumable, SHA-256 verified
- **Chat** — direct messages and group conversations over the encrypted P2P connection
- **Post-download scripts** — run custom JS/TS after a download completes

## Requirements

- [Bun](https://bun.sh) ≥ 1.0

## Installation

```bash
git clone https://github.com/geoffoliver/filenet.git
cd filenet
bun install
```

## Running

```bash
bun run build
bun run server
```

Open [http://localhost:3000](http://localhost:3000). On first launch the setup wizard walks you through the initial configuration.

For local development with hot reload, run the backend and the Next.js dev
server side by side instead:

```bash
bun run server   # UI + management API (:3000) + P2P (:7734)
bun run dev      # Next.js dev server with HMR (:3001)
```

Open [http://localhost:3001](http://localhost:3001) — `.env.development`
points the dev server's API calls at the backend on `:3000`.

The application runs two listeners in a single process:

| Listener   | Default | Purpose                                         |
| ---------- | ------- | ----------------------------------------------- |
| UI + API   | `:3000` | Static web UI and management API (same process) |
| P2P server | `:7734` | Encrypted WebSocket connections to peers        |

## Running as a standalone executable

Filenet also ships as a standalone executable with no external runtime
dependency — no separate Node/Bun/npm install required.

1. Download `filenet-bun-<platform>.zip` from the Releases page for your
   platform (`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`,
   `windows-x64`).
2. Extract it. It contains one file, `filenet` (`filenet.exe` on Windows),
   which you can keep anywhere.
3. Run it:

   ```bash
   ./filenet
   ```

4. Open `http://localhost:3000` in a browser to finish setup.

Your settings, identity, chats, and file index are stored in one database:

| Platform | Location                                                                              |
| -------- | ------------------------------------------------------------------------------------- |
| macOS    | `~/Library/Application Support/Filenet/filenet.db`                                    |
| Windows  | `%LOCALAPPDATA%\Filenet\filenet.db`                                                   |
| Linux    | `~/.local/share/filenet/filenet.db` (or under `$XDG_DATA_HOME`, if you have that set) |

Versions up to 0.2.10 kept it in a `data/` folder wherever the app was
launched from. The first time a newer version runs, it copies the most
recently used one to the location above and leaves the original alone. The
location in use is printed at startup.

Configuration is via environment variables: `PORT` (UI + management API,
default `3000`), `P2P_PORT` (default: the listening port configured in
Settings), `DATABASE_URL` (path to the database file, if you want it
somewhere else), `OPEN_BROWSER` (set to `0` to not open a browser at
startup, whatever the setting says), `SCAN_LOG` (default unset; set to `1`
to log background scan progress — folder scans started, running file count,
and completion — to the console).

Scanning your shared folders (hashing every file, extracting metadata) and
watching them for changes both run on separate background threads from the
UI/API server, so a large library — whether being indexed for the first
time or just configured as a new shared folder — won't make the rest of
the app unresponsive. Hashing itself is further spread across a small pool
of worker threads (sized to your CPU core count, capped at 8) so multiple
files hash in parallel — a real win for libraries with large files, since
hashing is normally the slowest part of indexing. `SCAN_LOG=1` is useful
for confirming a big initial scan is actually making progress.

To build these yourself: `bun run build:binaries` (every platform) or, for
one, `bash scripts/build-binaries.sh bun-darwin-arm64`. This requires Bun, plus
`bash`, `zip`, and a SHA-256 tool (`sha256sum` or `shasum`) on your PATH —
all standard on macOS/Linux; on Windows, run it under WSL or Git Bash.
Check a build with `bun scripts/smoke-binary.ts <path to filenet>`.

Filenet checks for new releases automatically (interval configurable in
Settings, default once every 24 hours — set to `0` to disable), downloads
and SHA-256-verifies them in the background, and shows a **Restart to
update** button in Settings once one is ready. Forks can point their users
at their own releases by setting the "Update repository" field in Settings
(`owner/repo`, default `geoffoliver/filenet`).

If the app doesn't come back up after clicking **Restart to update**, look
for `filenet.old` (`filenet.exe.old` on Windows) next to the executable. It's
the previous version, kept when an update couldn't be completed; rename it
back to `filenet` to restore it.

### File watching

Changes in your shared folders are picked up as they happen, using the
operating system's own change notifications. If a shared folder is on a drive
that gets unplugged, its files stay in the index, and the folder is rescanned
when the drive comes back.

On Linux, every subfolder counts against the kernel's inotify watch limit.
With a very large library you may need to raise
`fs.inotify.max_user_watches`; a message is logged if watching can't start,
and scanning still works without it.

## Configuration

All settings are available in the **Settings** page of the UI:

- **Name** — your display name shared with friends
- **Shared folders** — directories whose contents are indexed and shared
- **Download folder** — where downloaded files are saved
- **Auto-accept** — automatically accept friend requests from anyone, or require a password
- **Invite password** — peers who supply this password are auto-accepted
- **Rescan interval** — how often to re-index shared folders (0 = manual only)
- **Port** — the port peers connect to (default 7734); you must forward this port on your router
- **Auto-open browser** — automatically opens the app in your default browser when the server starts (default: on)

### Port forwarding

Filenet requires a manually forwarded port — there is no automatic NAT traversal. To allow peers to connect to you:

1. Find your router's admin interface (usually `192.168.1.1` or `192.168.0.1`)
2. Look for "Port Forwarding" or "Virtual Server"
3. Forward **TCP port 7734** (or your configured port) to your machine's local IP address
4. Share your **public IP address** (or a domain name pointing to it) with friends

> ⚠️ **Forward only the P2P port.** Never expose the web UI (port 3000) to the
> internet — it has no authentication and grants full control of the
> application, including browsing the host filesystem, to anyone who can reach
> it. The UI is meant for your home network only.

## Security

All peer-to-peer communication is encrypted at the application layer:

- **Key exchange**: X25519 ECDH, with both sides signing the entire exchange (including the temporary keys) via their Ed25519 identity key, so a third party can't insert itself into the connection undetected
- **Known friends**: once a friend is accepted, Filenet refuses to connect if a different identity answers at their address. The first connection to a new friend trusts whoever answers, so if you need certainty, compare node IDs over another channel. If a friend reinstalls and gets a new identity, remove them and add them again
- **Session encryption**: AES-256-GCM with a unique key and random IV per message — covers chat, search, friend requests, and file chunks
- **Identity**: your node ID is the SHA-256 of your public key, so it's cryptographically bound to your keypair

The transport is plain `ws://`, not `wss://` (TLS). A network observer can see which IPs are talking to each other, but cannot read the content of any messages. If you need to hide the fact of communication (not just its content), run Filenet behind a VPN or [Tailscale](https://tailscale.com).

The local database (SQLite) is **not** encrypted at rest. Anyone with filesystem access to the machine can read chat history, the file index, and friend lists.

## Post-download scripts

Scripts run in order after a download completes. Each script is a TypeScript/JavaScript file with a default export:

```typescript
import type { BunFile } from 'bun';

interface TransferStats {
  downloadTimeMs: number;
  bytesTransferred: number;
  maxSources: number;
}

export default async function ({ file, stats }: { file: BunFile; stats: TransferStats }) {
  // file  — the downloaded BunFile
  // stats — transfer statistics
  console.log(`Downloaded ${file.name} in ${stats.downloadTimeMs}ms`);
}
```

Add script paths in **Settings → Scripts** and reorder them. Scripts receive the file as a `BunFile` — if a script moves or renames the file, subsequent scripts in the chain receive the updated path.

## Development

```bash
# Run tests
bun test

# Lint
bun run lint

# Format
bun run format

# Build
bun run build
```

### Database

The app uses Drizzle ORM with SQLite. Migrations are applied automatically at startup. To generate a new migration after changing `server/schema.ts`:

```bash
bunx drizzle-kit generate
```

Test databases are created automatically by the test suite and cleaned up afterwards.
