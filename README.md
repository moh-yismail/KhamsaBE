# Khamsa API

Loyalty for local businesses: phone-based memberships, a point ledger, rewards, and printable business QR codes for daily customer visits. Express 5 + Prisma 6 + PostgreSQL 16, packaged as a single portable Node service.

This folder is a complete, self-contained repository. It does not depend on anything outside itself.

## What it does

- **One account, two roles.** Every user can be a member. Owning a business unlocks the provider endpoints; it does not remove member abilities.
- **Phone-first auth.** OTP codes are HMAC-hashed, expire in 5 minutes, rate-limited, and locked after five wrong attempts. In development the code is returned as `devCode` and printed to the server log.
- **Printed provider QR.** Customers scan the current business QR to record one visit per business per Saudi calendar day. Providers can refresh their QR, invalidating old links and printed images without resetting visit limits. Customers do not receive QR codes; staff can look them up using an 8-character member code.
- **An honest ledger.** Earn, redeem, and adjust are atomic transactions that always record the resulting balance.
- **Rewards with inventory.** Optional stock limits, archive/reactivate, and a pending → fulfilled redemption flow.
- **No cloud lock-in.** Plain PostgreSQL and env vars; run it in any container host.

## Quick start

Requirements: Node 20+, npm, and PostgreSQL 16 (local or Docker).

```bash
cp .env.example .env
npm install                    # also runs prisma generate
docker compose up -d db        # or point DATABASE_URL at your own Postgres
npm run db:push                # create the schema
npm run db:seed                # load demo businesses, members, rewards
npm run dev                    # http://localhost:4000
```

Check it:

```bash
curl http://localhost:4000/health
# { "status": "ok", "db": "up" }
```

### Docker (API + database)

```bash
docker compose up --build
```

The compose file exposes the API on `4000` and Postgres on `5432`. It uses `OTP_DEV_MODE=true` for the demo. Change every secret in `docker-compose.yml` before deploying, and set `OTP_DEV_MODE=false` once a real SMS/WhatsApp sender is wired in.

### Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Watch-mode API |
| `npm run build` | Bundle to `dist/` with tsup |
| `npm start` | Run the built API |
| `npm run typecheck` | TypeScript, no emit |
| `npm run db:push` | Sync schema without a migration |
| `npm run db:migrate` | Create a development migration |
| `npm run db:deploy` | Apply migrations in production |
| `npm run db:seed` | Seed the demo dataset |

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `4000` | |
| `DATABASE_URL` | local `khamsa:khamsa@localhost:5432/khamsa` | PostgreSQL connection string |
| `JWT_SECRET` | dev value | Sign JWTs; change in production |
| `QR_SECRET` | dev value | Legacy membership-token HMAC key; provider visit QR uses persisted random tokens |
| `OTP_SECRET` | dev value | HMAC key for OTP hashes |
| `OTP_TTL_MINUTES` | `5` | Code lifetime |
| `OTP_DEV_MODE` | `true` | Return `devCode` and log codes |
| `CORS_ORIGIN` | `*` | Restrict to the web origin in production |

The process warns if production still uses the development JWT secret.

## Demo accounts

All demo users share the same flow: request a code, then verify it. With `OTP_DEV_MODE=true` the response includes the code.

| Phone | Name | Role |
| --- | --- | --- |
| `+966500000001` | Omar Al-Harbi | Owner, Five Beans Coffee |
| `+966500000010` | Noura Al-Saud | Owner, Glow Studio |
| `+966500000011` | Faisal Al-Qahtani | Owner, Butter & Crumb |
| `+966500000002` | Sara Al-Otaibi | Member |
| `+966500000003` | Khalid Al-Dosari | Member |
| `+966500000004` | Layla Al-Zahrani | Member |
| `+966500000005` | Yousef Al-Mutairi | Member |
| `+966500000006` | Reem Al-Ghamdi | Member |

Seeded businesses: Five Beans Coffee, Butter & Crumb, Glow Studio, Pulse Fitness, Dune Books. Sara belongs to Five Beans, Glow, and Butter & Crumb. Any unknown phone becomes a fresh member on first login.

Member codes in the demo include `SARAFB01`, `KHALFB01`, `LAYLGL01`, and `REEMDB01`.

## API

Base URL: `http://localhost:4000`. All responses are JSON. Authenticated routes expect `Authorization: Bearer <jwt>`.

Errors use a single shape:

```json
{ "error": { "code": "INSUFFICIENT_POINTS", "message": "This member does not have enough points" } }
```

### Auth — `/auth`

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| `POST` | `/request-otp` | `{ phone }` | `{ ok, phone, expiresAt, devCode? }` |
| `POST` | `/verify-otp` | `{ phone, code }` | `{ token, user, businesses }` |
| `GET` | `/me` | — | `{ user, businesses }` |
| `PATCH` | `/me` | `{ name?, email?, avatarUrl? }` | `{ user }` |

OTP requests are limited to one per 20 seconds per phone. Codes are consumed on success.

### Public — `/public`

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/businesses?search=&category=` | `{ items, categories }` |
| `GET` | `/businesses/:slug` | `{ business, rewards, membership: null }` |
| `GET` | `/stats` | `{ businesses, members, rewards }` |

### Member — `/client`

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/home` | — | `{ user, memberships, businesses, activity, pendingRedemptions, stats }` |
| `GET` | `/businesses?search=&category=` | — | `{ items, categories }`; each item includes `joined` |
| `GET` | `/businesses/:slug` | — | `{ business, rewards, membership }` |
| `POST` | `/businesses/:businessId/join` | — | `201 { membership }` |
| `GET` | `/memberships` | — | `{ items }` |
| `GET` | `/memberships/:membershipId` | — | `{ membership, rewards, transactions, redemptions }` |
| `POST` | `/businesses/:businessId/visits` | `{ qrToken }` | `201 { membership, claim, visitIncrement: 1 }`; validates the current provider QR, automatically joins new customers and unlocks the visit prize at the target |
| `POST` | `/memberships/:membershipId/redeem` | `{ rewardId }` | `201 { redemption, transaction }` |
| `GET` | `/activity?take=` | — | `{ items }` |

Member redemptions are created as `PENDING` so staff can hand over the reward in person.

### Provider — `/provider`

Every route requires an owned business. If the user has no business, `POST /business` creates one and promotes the account to `PROVIDER`.

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| `POST` | `/business` | `{ name, category, description?, address?, phone?, logoUrl?, currency?, pointsPerCurrency? }` | `201 { business }` |
| `GET` | `/business` | — | `{ business }` |
| `GET` | `/visit-qr` | — | `{ businessId, qrToken }`; obtains or initializes the current provider QR |
| `POST` | `/visit-qr/refresh` | — | `{ businessId, qrToken }`; replaces the token and invalidates old QR images |
| `PATCH` | `/business` | same fields, partial | `{ business }` |
| `GET` | `/dashboard` | — | `{ business, stats, recentTransactions, pendingRedemptions, topMembers }` |
| `POST` | `/scan` | `{ code }` | `{ membership }`; lookup only, does not count a visit |
| `GET` | `/customers?search=&take=` | — | `{ items }` |
| `GET` | `/customers/:membershipId` | — | `{ membership, rewards, transactions, redemptions }` |
| `POST` | `/transactions/earn` | `{ membershipId, points }` or `{ membershipId, amount }`, plus `note?` | `201 { transaction, membership }` |
| `POST` | `/transactions/adjust` | `{ membershipId, points, note }` | `201 { transaction, membership }` |
| `GET` | `/transactions?take=` | — | `{ items }` |
| `GET` | `/rewards` | — | `{ items }` |
| `POST` | `/rewards` | `{ title, description?, pointsCost, stock?, active? }` | `201 { reward }` |
| `PATCH` | `/rewards/:rewardId` | partial reward | `{ reward }` |
| `DELETE` | `/rewards/:rewardId` | — | `{ reward }` archived (`active: false`) |
| `GET` | `/redemptions?status=` | — | `{ items }`; `PENDING`, `FULFILLED`, `CANCELLED`, or `ALL` |
| `POST` | `/redemptions/:redemptionId/fulfill` | — | `{ redemption }` |
| `POST` | `/memberships/:membershipId/redeem` | `{ rewardId }` | `201 { redemption, transaction, membership }`; fulfils immediately |

`amount` earning is converted with the business rate (`pointsPerCurrency`) and always awards at least one point. Adjustments are whole numbers, may be negative, and cannot take a balance below zero.

Business create/update also accepts optional `logoUrl` and `bannerUrl` fields. `bannerUrl` must be an HTTP(S) image URL or `null` to clear it. Public business and membership responses include these branding URLs. Apply `npm run db:push` to add the nullable `Business.bannerUrl` column before deploying banner support.

### Admin — `/admin`

Admin routes require the `ADMIN` role. `GET /businesses/:businessId` returns business details and activity. `PATCH /businesses/:businessId` accepts partial business fields, including `visitTarget`, `visitReward`, `wheelEnabled`, and `wheelCost`. `GET /rewards?businessId=` returns rewards for that business; admin reward create, update, and delete use `/rewards` and `/rewards/:rewardId`.

### Visit QR behavior

- The provider obtains `{ businessId, qrToken }` from `GET /provider/visit-qr` and prints `/visit/:businessId?qr=:qrToken` from the public web deployment. The immutable ID keeps the QR valid after a business rename. Customers scan it with their phone camera or the web app's Member → Scan QR screen and sign in.
- `POST /provider/visit-qr/refresh` generates a cryptographically random replacement token, persisted in `Business.visitQrToken`. Old links and printed copies immediately stop working (`410 VISIT_QR_EXPIRED`) and must be replaced. Refreshing preserves existing visits and prizes and does not reset the daily limit. Only the business owner can obtain or refresh the token; public business responses do not expose it.
- `POST /client/businesses/:businessId/visits` atomically checks `Membership.lastVisitAt`, increments visits, and creates a `PENDING` visit-prize claim when the target is reached. Staff fulfil the prize after handing it over.
- Repeat scans, reloads, and concurrent requests by the same customer at the same business are rejected with `409 ALREADY_VISITED_TODAY` until the next calendar day in `Asia/Riyadh`.
- Provider member-code lookups and points earning do not add visits.
- Apply the updated schema with `npm run db:push` before deploying: daily visits and QR refresh require the nullable `Membership.lastVisitAt` and `Business.visitQrToken` columns. Replace old tokenless QR images. A current printed URL can be shared or saved until refreshed, so it is not proof of physical presence.

## Data model

`User` → `Business` (owner) → `Membership` (user + business) → `Transaction` / `Redemption`; each business owns `Reward`s. Points live on the membership (`points`, `lifetimePoints`), and every movement is a transaction with `points` and `balanceAfter`.

## Testing

Run the isolated provider scan regression checks (no database required):

```bash
node --import tsx --test scripts/loyalty-qr.test.mjs
```

With the API running and the database seeded:

```bash
node scripts/smoke.mjs
```

The smoke test covers auth, public pages, member flows, provider dashboard, daily visits, member-code lookup, earning, adjusting, rewards, and redemptions. It mutates demo data — reseed before showing the demo:

```bash
npm run db:seed
```

## Deploy notes

- Build the image from this folder: `docker build -t khamsa-api .`.
- Run migrations with `npm run db:deploy` (or `npx prisma migrate deploy`) before starting a new image.
- Set real `JWT_SECRET`, `QR_SECRET`, and `OTP_SECRET`; set `OTP_DEV_MODE=false`.
- Set `CORS_ORIGIN` to the deployed web origin.
- The container listens on `0.0.0.0` and reads `PORT`; put TLS and a reverse proxy in front.
- Replace `logOtp` in `src/routes/auth.ts` with a real SMS/WhatsApp sender when a provider is chosen. The hashing, expiry, rate limit, and verification flow stay unchanged.
