# HALQA — Local Self-Hosted LiveKit Setup (Phase 6A)

This guide covers running a LiveKit server on Windows for local development and two-participant audio verification. No VPS, domain, Docker, or WSL2 is required.

---

## Prerequisites

- Node.js 18 or later
- Windows 10 or Windows 11
- HALQA repository checked out
- XAMPP MySQL running (backend database)
- Redis running (optional in dev — backend falls back to in-memory)

---

## Step 1 — Download the LiveKit binary

1. Go to https://github.com/livekit/livekit/releases
2. Find the latest stable release compatible with livekit-server-sdk 2.6.x (minimum server v1.7.2).
3. Download `livekit_<version>_windows_amd64.zip`.
4. Extract `livekit-server.exe` to a convenient location, for example `C:\livekit\`.

---

## Step 2 — Start the LiveKit server

```powershell
cd C:\livekit
.\livekit-server.exe --dev --bind 0.0.0.0
```

`--dev` mode uses static credentials:

| Setting    | Value    |
|------------|----------|
| API key    | `devkey` |
| API secret | `secret` |
| Port       | `7880`   |

The server listens on port 7880. No TLS certificate is required for local development.

---

## Step 3 — Start the HALQA backend with local LiveKit env vars

Open a new PowerShell terminal in the `backend` directory and export the env vars before starting:

```powershell
cd backend
$env:LIVEKIT_URL="ws://localhost:7880"
$env:LIVEKIT_API_KEY="devkey"
$env:LIVEKIT_API_SECRET="secret"
npm run dev
```

> **Important:** `dotenv` loads only `backend/.env` at startup. Shell exports override `.env` values for the current shell session and are the correct mechanism here — do NOT modify `backend/.env`.

---

## Step 4 — Verify

1. Open http://localhost:3000 in two browser tabs, logged in as two different users.
2. Join the same Voice Club room from both tabs.
3. Confirm real audio passes between the tabs.
4. Check backend logs: they must show `ws://localhost:7880`, not any `*.livekit.cloud` URL.
5. Run `git status` — confirm `backend/.env` is unchanged.

---

## Production note

`backend/.env` with Cloud credentials is **not** modified by this guide. When the backend starts without the shell env vars above, it continues to use the production LiveKit Cloud configuration. `livekitConfig.js` exists and is tested in Phase 6A, but it is not yet wired into the production execution path — that integration is Phase 6B.

---

## What this guide does NOT cover

- Docker deployment
- TLS / HTTPS / WSS for production
- TURN server configuration
- Production migration to self-hosted LiveKit
- Hetzner VPS or any cloud infrastructure
- NAT traversal or public IP advertisement

These topics are Phase 6B scope and require separate owner authorization before implementation.
