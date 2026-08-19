# Spark Backend

Backend API and real-time signaling server for **Spark** — a WebRTC-based random video chat application (Omegle/Chatroulette-style). It handles user authentication, profile management, and pairs strangers together for peer-to-peer video calls via Socket.IO signaling.

---

## Table of Contents

- [Tech Stack](#tech-stack)
- [How the App Works](#how-the-app-works)
  - [1. Authentication Flow](#1-authentication-flow)
  - [2. Random Matching & Video Chat Flow](#2-random-matching--video-chat-flow)
  - [3. WebRTC Peer Connection Flow](#3-webrtc-peer-connection-flow)
  - [4. Ending a Call (Skip / Stop / Disconnect)](#4-ending-a-call-skip--stop--disconnect)
- [Project Structure](#project-structure)
- [Database Schema](#database-schema)
- [Setup & Installation](#setup--installation)
- [Environment Variables](#environment-variables)
- [REST API Routes](#rest-api-routes)
  - [Auth Routes](#auth-routes-apiauth)
  - [User Routes](#user-routes-apiusers)
  - [Health Check](#health-check)
- [Socket.IO Events](#socketio-events)
  - [Client → Server](#client--server-events)
  - [Server → Client](#server--client-events)
- [Security](#security)

---

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js |
| Web framework | Express 4 |
| Real-time | Socket.IO 4 (WebSocket + polling, used only for signaling — not for media) |
| Database | MySQL (via `mysql2/promise`) |
| Auth | JWT (`jsonwebtoken`) + `bcryptjs` password hashing |
| File uploads | `multer` (avatar images, stored on local disk) |
| Validation | `express-validator` |
| Security middleware | `helmet`, `cors`, `express-rate-limit` |
| Logging | `morgan` |

The actual video/audio stream between two users is **peer-to-peer WebRTC** — this server never touches the media, it only exchanges the connection metadata (SDP offers/answers and ICE candidates) needed for two browsers to find each other.

---

## How the App Works

### 1. Authentication Flow

1. A user registers (`POST /api/auth/register`) with name, email, password, and optional gender.
2. The password is hashed with `bcrypt` (cost factor 12) and the user row is inserted along with a blank `user_stats` row.
3. The server issues a short-lived **access token** (15 min) and a long-lived **refresh token** (7 days), both signed JWTs. The refresh token is also persisted in the `refresh_tokens` table so it can be revoked/rotated.
4. The client stores both tokens. Every authenticated REST request sends `Authorization: Bearer <accessToken>`.
5. When the access token expires, the client calls `POST /api/auth/refresh` with the refresh token. The server verifies it against the DB, deletes the old one, and issues a new access + refresh token pair (rotation).
6. `POST /api/auth/logout` deletes the refresh token from the DB, effectively invalidating that session.
7. The same JWT is reused to authenticate the **Socket.IO connection** (see below) — no separate login is needed for real-time features.

### 2. Random Matching & Video Chat Flow

Matching state is kept **in memory** (not in the DB) inside [signaling.js](src/socket/signaling.js), using:

- `waitingQueue` — array of users currently waiting for a partner.
- `activeRooms` — map of `roomId -> { user1, user2, startedAt, sessionUuid }` for ongoing calls.
- `userSocketMap` — map of `userId -> current socketId`, so reconnects don't leave stale entries.

Flow:

1. Client connects to Socket.IO with the JWT access token (`socket.handshake.auth.token`). The server verifies it, loads the user from MySQL, and rejects the connection if the token is invalid, the user doesn't exist, or the user is banned.
2. Client emits `find_match`.
3. Server looks for the first eligible partner in `waitingQueue` (excluding the user themself and anyone they've blocked).
   - **No partner available:** the user is pushed into `waitingQueue` and gets a `waiting` event. If they're still alone after 8 seconds, they get a `no_users_online` event.
   - **Partner found:** both users are removed from the queue, a `roomId` and `sessionUuid` are generated, the pairing is stored in `activeRooms`, a row is inserted into the `sessions` table, and both sockets receive `match_found` with each other's public profile info. One side is flagged `isInitiator: true` (they will create the WebRTC offer).

### 3. WebRTC Peer Connection Flow

Once matched, the two clients negotiate a direct WebRTC connection using the server purely as a relay for signaling messages (the server looks up which socket is "the other side" of the room and forwards the payload):

1. Initiator creates an SDP offer and emits `webrtc_offer` → server forwards to the partner.
2. Partner creates an SDP answer and emits `webrtc_answer` → server forwards back.
3. Both sides exchange `ice_candidate` events as ICE candidates are discovered, forwarded the same way.
4. Once ICE negotiation completes, video/audio flows **directly between the two browsers** (peer-to-peer) — no media touches this server.

### 4. Ending a Call (Skip / Stop / Disconnect)

- **`skip`** — user wants a new random partner. The current room is closed, the partner is told via `partner_disconnected`, the session's duration/end time is saved to MySQL, and the skip is recorded in both users' `user_stats` (skips_given / skips_received). The skipping user then typically re-emits `find_match`.
- **`stop`** — user wants to leave chat entirely. Same cleanup as skip, plus the user is removed from the queue if present, and they receive a `stopped` acknowledgment.
- **`disconnect`** (browser closed, network drop, etc.) — same room/session cleanup runs automatically, and the user is removed from `userSocketMap`/queue.

A background heartbeat logs queue/room/online counts to the console every 30 seconds for debugging.

---

## Project Structure

```
src/
├── index.js                  # App entry point: Express setup, middleware, routes, HTTP+Socket.IO server bootstrap
├── config/
│   ├── db.js                 # MySQL connection pool + connection test
│   └── migrate.js            # One-off script that creates the database & all tables
├── controllers/
│   ├── authController.js     # register, login, refresh, logout, getMe
│   └── userController.js     # profile, password change, avatar upload, block, report, session history
├── middleware/
│   └── auth.js                # authenticate / optionalAuth JWT middleware for REST routes
├── routes/
│   ├── auth.js                # /api/auth/* route definitions + validation rules
│   └── users.js               # /api/users/* route definitions + multer avatar config + validation rules
└── socket/
    └── signaling.js           # Socket.IO JWT auth, matchmaking queue, WebRTC signaling relay, session tracking
uploads/                       # Local disk storage for uploaded avatar images (served at /uploads)
```

---

## Database Schema

Created by `npm run migrate` ([migrate.js](src/config/migrate.js)). All tables use InnoDB + `utf8mb4`.

| Table | Purpose |
|---|---|
| `users` | Account info: uuid, name, email, password hash, avatar, gender, active/banned flags |
| `refresh_tokens` | Persisted refresh tokens per user, for rotation/revocation |
| `sessions` | One row per video-chat pairing: the two users, start/end time, duration, who ended it |
| `reports` | User-submitted abuse reports, tied to a reporter/reported user and optionally a session |
| `user_stats` | Aggregate per-user counters: total sessions, total time, skips given/received, reports made/received |
| `blocked_users` | Which users have blocked which other users (excluded from matching) |

---

## Setup & Installation

```bash
npm install
```

Create a `.env` file (see [`.env.example`](.env.example) for the full list) with at minimum your MySQL credentials and a `JWT_SECRET`.

Create the database and tables:

```bash
npm run migrate
```

Run in development (auto-restart via nodemon):

```bash
npm run dev
```

Run in production:

```bash
npm start
```

The server logs the API base URL, WebSocket URL, and health-check URL on startup.

---

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `5000` |
| `NODE_ENV` | `development` or `production` (affects morgan log format) | `development` |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | MySQL connection details | `localhost` / `3306` / `root` / `''` / `spark_db` |
| `JWT_SECRET` | Secret used to sign access & refresh tokens **(required)** | — |
| `JWT_EXPIRES_IN` | Informational only; actual expiry is hardcoded in `authController.js` (15m access / 7d refresh) | `7d` |
| `ALLOWED_ORIGINS` | Comma-separated list of allowed CORS origins for both Express and Socket.IO | none → `*` |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | General `/api/*` rate limit window and max requests | `900000` (15m) / `100` |
| `MAX_FILE_SIZE_MB` | Max avatar upload size | `5` |
| `UPLOAD_DIR` | Disk folder for avatar uploads | `uploads/avatars` |

Note: `/api/auth/*` has a stricter, separate rate limit hardcoded in `index.js` (20 requests / 15 min).

---

## REST API Routes

All JSON responses follow the shape `{ success: boolean, message?, data?, errors? }`.

### Auth Routes (`/api/auth`)

| Method | Route | Auth | Body | Description |
|---|---|---|---|---|
| POST | `/api/auth/register` | — | `name, email, password, gender?` | Create account, returns user + access/refresh tokens |
| POST | `/api/auth/login` | — | `email, password` | Login, returns user + access/refresh tokens |
| POST | `/api/auth/refresh` | — | `refreshToken` | Rotates and returns a new token pair |
| POST | `/api/auth/logout` | — | `refreshToken` | Revokes the given refresh token |
| GET | `/api/auth/me` | Bearer token | — | Returns current user profile + stats |

### User Routes (`/api/users`)

All routes require `Authorization: Bearer <accessToken>`.

| Method | Route | Body / Form | Description |
|---|---|---|---|
| GET | `/api/users/profile` | — | Get own profile + stats |
| PUT | `/api/users/profile` | `name?, gender?` | Update name and/or gender |
| PUT | `/api/users/change-password` | `currentPassword, newPassword` | Change password; revokes all refresh tokens (forces re-login) |
| POST | `/api/users/avatar` | multipart form field `avatar` (jpg/jpeg/png/webp, ≤ `MAX_FILE_SIZE_MB`) | Upload/replace avatar image |
| POST | `/api/users/block` | `targetUuid` | Block another user (excluded from future matches) |
| POST | `/api/users/report` | `targetUuid, reason, description?, sessionUuid?` | File an abuse report. `reason` ∈ `inappropriate, harassment, spam, nudity, underage, other` |
| GET | `/api/users/sessions` | query `page?, limit?` (max 50) | Paginated past video-chat session history |

### Health Check

| Method | Route | Description |
|---|---|---|
| GET | `/api/health` | Returns `{ success, status: 'ok', timestamp, uptime }` |

Uploaded avatars are served statically at `/uploads/<path>` (e.g. `/uploads/avatars/avatar_1_<uuid>.png`).

---

## Socket.IO Events

Connect with a JWT in the handshake: `io(URL, { auth: { token: accessToken } })`. The connection is rejected if the token is missing, invalid, expired, belongs to a non-existent/inactive user, or a banned user.

### Client → Server events

| Event | Payload | Description |
|---|---|---|
| `find_match` | — | Join the matchmaking queue / get matched immediately if someone is waiting |
| `webrtc_offer` | `{ roomId, offer }` | Forward an SDP offer to the room partner |
| `webrtc_answer` | `{ roomId, answer }` | Forward an SDP answer to the room partner |
| `ice_candidate` | `{ roomId, candidate }` | Forward an ICE candidate to the room partner |
| `skip` | — | End current call and prepare to find a new partner |
| `stop` | — | End current call and leave the matchmaking queue |

### Server → Client events

| Event | Payload | When |
|---|---|---|
| `waiting` | `{ queueLength }` | Added to the queue, no partner yet |
| `no_users_online` | — | Still alone in the queue after 8 seconds |
| `match_found` | `{ roomId, sessionId, partner: { id, name, gender }, isInitiator }` | Paired with another user |
| `webrtc_offer` | `{ offer, roomId }` | Partner sent an SDP offer |
| `webrtc_answer` | `{ answer, roomId }` | Partner sent an SDP answer |
| `ice_candidate` | `{ candidate, roomId }` | Partner sent an ICE candidate |
| `webrtc_error` | `{ message, roomId }` | Signaling failed (e.g. room no longer exists) |
| `partner_disconnected` | — | The other user skipped, stopped, or disconnected |
| `skipped` | — | Acknowledgment that your `skip` was processed |
| `stopped` | — | Acknowledgment that your `stop` was processed |

---

## Security

- Passwords hashed with `bcrypt` (cost 12), never stored or returned in plaintext.
- JWT access tokens are short-lived (15 min); refresh tokens are stored server-side so they can be revoked and are rotated on every use.
- `helmet` sets protective HTTP headers; CORS is restricted to `ALLOWED_ORIGINS` when configured.
- General API and auth-specific rate limiting guard against brute force and abuse.
- Banned users (`is_banned`) are blocked at both the REST auth middleware and the Socket.IO handshake.
- Users can block others (excluded from future matches) and report abusive partners; reports are tied to the specific session when possible.
