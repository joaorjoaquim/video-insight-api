# video-insight-api — Project Context for AI

## What This Is

Fastify v5 + TypeScript REST API for SummaryVideos. Handles auth, video processing pipeline (transcribe from the public URL → AI analysis), and a credit-based billing system. Deployed on Vercel (serverless) and Docker.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Framework | Fastify v5.2.1 |
| Language | TypeScript |
| ORM | TypeORM v0.3.20 |
| Database | PostgreSQL |
| Cache | Redis (Upstash) |
| Auth | @fastify/jwt + bcrypt |
| Validation | @sinclair/typebox |
| Transcription | Gemini reading the YouTube URL, Supadata captions as fallback |
| AI | OpenAI gpt-4o-mini |
| Deployment | Vercel serverless + Docker |

---

## Project Structure

```
src/
├── server.ts                             # Fastify app setup, plugins registration
├── api/index.ts                          # Vercel serverless handler
├── local.ts                              # Local dev entry point (+ node-cron jobs)
├── config/
│   ├── db.config.ts                      # TypeORM PostgreSQL (read/write replicas, pooling)
│   ├── redis.config.ts                   # Redis/Upstash
│   ├── rate-limits.ts                    # RATE_LIMITS: every shared limit (rule, subject, max, window, what a failing store means)
│   ├── aws.config.ts                     # AWS S3 (audio storage)
│   └── logger.ts                         # Pino logger
├── entities/
│   ├── User.ts                           # id, email, credits, GitHub fields, referral fields, ...
│   ├── Video.ts                          # id, url, status, summary, transcript, insights, mindMap, duration
│   ├── CreditTransaction.ts              # amount, type, status, referenceId, referenceType, tokensUsed
│   ├── VideoProcessingLog.ts             # Processing audit trail
│   ├── PromoCode.ts                      # code, credits, maxUses, usedCount, expiresAt, isActive
│   ├── PromoCodeRedemption.ts            # promoCodeId, userId, redeemedAt (unique per user+code)
│   ├── RateLimitHit.ts                   # rate_limit_hits: key (rule + keyed hash), hits, expiresAt
│   └── Setting.ts                        # settings: key, value. A row overrides the env variable of the same name
├── repositories/                         # TypeORM data access layer
│   └── promo-code.repository.ts
├── lib/
│   ├── claim-video.ts                    # Conditional UPDATEs that move a video from one stage to the next
│   ├── fail-video.ts                     # Failure + refund in one transaction
│   ├── ledger.ts                         # The only statements that move a balance: each writes its ledger row too
│   ├── rate-limit.ts                     # The limiter: keys, timeout, rest after a store failure, the text of the wait
│   ├── rate-limit-store.ts               # The two statements on rate_limit_hits: count a request, delete ended windows
│   ├── settings.ts                       # refreshSettings: the table `settings` into this instance, one read in 30 s
│   └── secure-compare.ts                 # crypto.timingSafeEqual wrapper (SHA-256 hashed)
├── services/
│   ├── user.service.ts                   # User CRUD, OAuth user creation/update, referral code generation
│   ├── credit.service.ts                 # Admin grant/deduct, the two referral payments, history
│   ├── oauth.service.ts                  # Google + Discord + GitHub OAuth flows
│   ├── video.service.ts                  # Re-exports of the video modules for the controllers
│   ├── submission.service.ts             # Charge + create a video in one transaction, limits per user
│   ├── video-read.service.ts             # Light reads for the list and the status, progress of a video
│   ├── video-pipeline.service.ts         # Step A (transcript), step B (analysis), job polling, reaper
│   ├── transcript-providers/             # gemini, supadata, videodowncut (flag), daily cap, YouTube URL parsing
│   ├── analysis/                         # Transcript → summary, parts and points with evidence (prompts, models, quotes)
│   ├── promo.service.ts                  # Promo code redemption (DB transaction), admin create/list
│   ├── account.service.ts                # Delete and export an account, daily clean-up
│   ├── share.service.ts                  # Public links: open, close, what a visitor sees, reports
│   └── cron.service.ts                   # runExpirePromoCodes (the daily clean-up, with sweepAbandonedVideos), runWeeklyCreditRestore
├── controllers/                          # Request handlers
│   ├── auth.controller.ts
│   ├── credit.controller.ts
│   ├── promo.controller.ts               # POST /credits/redeem + admin promo routes
│   ├── referral.controller.ts            # GET /user/referral
│   └── cron.controller.ts               # GET /internal/cron/*
├── routes/
│   ├── index.ts                          # Route aggregator
│   ├── auth.routes.ts
│   ├── user.routes.ts                    # + GET /referral
│   ├── credit.routes.ts                  # + /redeem, /admin/promo, /admin/promos
│   ├── video.routes.ts
│   └── cron.routes.ts                    # /internal/cron/expire-promos, /restore-credits
├── schemas/                              # TypeBox request/response validation
├── plugins/
│   ├── auth.ts                           # JWT verification middleware
│   ├── rate-limit.ts                     # fastify.limit(...rules): a route's preHandler, after authenticate
│   └── errorHandler.ts
└── migrations/
    └── GrowthSystemMigration.ts          # User columns + promo_codes + promo_code_redemptions tables
```

---

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/auth/signup` | — | Register email/password → `{ user, token }`. Accepts optional `referralCode`. |
| POST | `/auth/login` | — | Login → `{ user, token }` |
| GET | `/auth/oauth/:provider` | — | Redirect to OAuth (`google` \| `discord` \| `github`) |
| GET | `/auth/callback/:provider` | — | OAuth callback, redirects to `/auth/callback` on the web, with nothing (the session is in the cookie) or `?error=oauth_failed` \| `email_unverified` |
| GET | `/user/profile` | JWT | Current user data |
| GET | `/user/:id` | — | Get user by ID |
| GET | `/user/referral` | JWT | Referral code + URL + stats; auto-generates code if missing |
| GET | `/user/me/export?after=` | JWT | A copy of everything, ten videos a page; `next` is null at the end |
| DELETE | `/user/me` | JWT + session cookie | Body `{ confirm: <e-mail> }` → 204. Erases the person and all that points to them |
| POST | `/video` | JWT | Submit a YouTube URL. 422 `UNSUPPORTED_URL`, 429 `TOO_MANY_IN_PROGRESS`, 400 `INSUFFICIENT_CREDITS` |
| GET | `/video` | JWT | List user's videos (card fields only, 100 at most) |
| GET | `/video/:id` | JWT | Get video details |
| GET | `/video/:id/status` | JWT | Status, `step` and `progress` (under 1 kB) |
| POST | `/video/:id/share` | JWT | Open the public link, or return the open one → `{ shareId }`. Refusals carry a `code` |
| DELETE | `/video/:id/share` | JWT | Close it for good → `{ purged }` |
| GET | `/shared/:shareId` | — | What a visitor sees (`toPublicSummary`, field by field). 410 closed, 404 unknown |
| POST | `/shared/:shareId/report` | — | A visitor's report: 5 an hour per link, 100 a day in total |
| GET | `/credits` | JWT | Balance + transaction history (limit, offset) |
| POST | `/credits/redeem` | JWT | Redeem a promo code once per user |
| POST | `/credits/claim/github` | no | 410: stars and forks earn nothing (D-010, GitHub policies) |
| POST | `/credits/admin/grant` | X-Admin-Hash | Grant credits to user |
| POST | `/credits/admin/deduct` | X-Admin-Hash | Deduct credits from user |
| POST | `/credits/admin/promo` | X-Admin-Hash | Create promo code |
| GET | `/credits/admin/promos` | X-Admin-Hash | List all promo codes |
| GET | `/internal/cron/expire-promos` | Bearer CRON_SECRET | Daily clean-up: expired promo codes, expired sessions, reports older than a year, events older than 29 days, rows of deleted accounts, ended rate-limit windows; and the sweep of abandoned videos |
| GET | `/internal/cron/restore-credits` | Bearer CRON_SECRET | Restore weekly credit floor (default 100) |

---

## Auth

Access token: 15 minutes, returned on signup/login/refresh. Refresh token: 30 days, HttpOnly cookie, only its hash in `refresh_tokens`. Each use trades it for one successor, derived from it, under a lock per person (`src/services/auth.service.ts`): the same token presented again within 60 s gets the live one, later it ends the whole session. `revokeAllForUser` ends every session of a person. Proved by `scripts/api-session-check.ts` in the workspace, on a local Postgres.

OAuth providers: `google`, `discord`, `github`. A sign-in is tied to the browser that started it (`src/lib/oauth-transaction.ts`: signed 10-minute cookie, `state`, PKCE), and an e-mail the provider does not say it confirmed never opens or creates an account.

Admin routes: `X-Admin-Hash` header, compared with `ADMIN_CREDIT_HASH` env var using timing-safe compare (`crypto.timingSafeEqual` + SHA-256). Rate-limited 10 req/15 min per address, the four routes in one bucket shared by every instance (`admin_ip`); while the rate-limit store fails they answer 503 `RATE_LIMIT_UNAVAILABLE`.

Cron routes: `Authorization: Bearer <CRON_SECRET>` header (Vercel injects automatically). 5 req/5 min per IP in the memory of each instance only: a burst guard, not shared.

---

## Rate limiting

Two layers. The limits are the rules of `src/config/rate-limits.ts` (`RATE_LIMITS`, the only place a number lives): login by address (a minute and an hour) and by the e-mail typed, signup, OAuth callback (only when the cookie of a sign-in in progress came), refresh (only when its cookie came) and reports by address; `POST /video`, redeem, share links, export and delete by user id; the four admin routes in one bucket by address. They count in Postgres (`rate_limit_hits`, one atomic upsert per request, the database's clock), so every serverless instance sees the same count. A route asks for its rules with `preHandler: fastify.limit('<rule>', ...)` (`src/plugins/rate-limit.ts`), after body validation and after `authenticate`: a refused request never reaches its handler.

- Refusal: 429 `{ message: 'Too many requests, retry in <n> <second|minute|hour>[s]', code: 'RATE_LIMITED' }` with `Retry-After`. The web reads the wait from the text (CORS hides the header), so `waitText` is a contract. On the OAuth callback it ends as the redirect to `/auth/callback?error=oauth_failed`. The limiter never answers 401.
- Keys: `<rule>:<32 hex of an HMAC>` with a key derived from `JWT_SECRET`. The table holds no address, e-mail or user id; IPv6 counts by /64.
- Store failure (1.5 s timeout, then 30 s without calls on that instance): rules with `whenStoreFails: 'refuse'` (redeem, admin) answer 503 `RATE_LIMIT_UNAVAILABLE` with `Retry-After: 30`; the others let the request through. A rest that began with a timeout ends when the abandoned query answers (a database waking up answers late), at most once per 30 s.
- The statement counts with `clock_timestamp()`, not `now()`: a statement that waited for a row being created would otherwise measure the window from before it existed.
- Logs: `rate_limited` (`rule`, `userId` when signed in), once per key per window per instance; `rate_limit_store_error` (`reason`, `errorCode`), once per rest. A 429 writes no `unhandled_request_error`.
- Ended windows are deleted by the daily clean-up (`deleteExpiredRateLimits`).
- `@fastify/rate-limit` stays only as a burst guard in the memory of each instance: 100/min per address on every route, 5/5 min on the cron routes, 600/min on `GET /shared/:shareId`. It is not a limit: each instance starts at zero.
- Specs pass a store of their own: `buildServer({ rateLimitStore })` with `__tests__/helpers/memory-rate-limit-store.ts`. Without it the real store fails at once (no database in jest), which means `allow` rules pass and `refuse` rules answer 503. Proved on a local Postgres by `scripts/api-rate-limit-check.ts` in the workspace.
- `trustProxy` is on only on Vercel, which overwrites `X-Forwarded-For`. Moving the API (T0.21) means deciding that line again.

---

## Video Pipeline

`pending → transcribing → completed | failed`; `lastStage` tells where a `transcribing` video is: `transcribe`, `job` (queued at a provider), `transcribed`, `ai`, `reaped`.

1. **Step A** (`startVideoDownload`, in background after `POST /video` or the first status poll): oEmbed title → free token count for the duration → limits → Gemini in parallel 5-min windows → Supadata captions → VideoDownCut only with `VDC_ENABLED=true`. Ends in `transcribed`, `job` or `failed`.
2. **Step B** (`startAnalysis`, right after step A in the same function; the next status poll starts it if step A ran long): the analysis (`services/analysis/`): an outline of the whole transcript, then the points of each part in parallel. Models in order: Gemini, its sibling, Gemini again, OpenAI. If it fails the credits go back (`ANALYSIS_FAILED`) and the transcript stays, so sending the link again only redoes this step.

A video somebody already had processed (same YouTube id, transcribed by Gemini, no hole) is not sent to Gemini again (`reuseVideo`): the whole result is copied when the analysis is complete, in the same language and not older than `PROMPT_VERSION`; otherwise only its transcript is, and the analysis runs.

Rules that keep it correct:
- The analysis is written in the language of the person (`dashboard.meta.language`, written at submission, default `pt-BR`), not of the video. A point goes out only if its quote is found in the transcript, and the quote shown is the transcript's own text. No time is ever estimated: a line without one has `time: ""`, and what depends on it has no `startSeconds`.
- Every paid call is counted first: minutes of video (`reserveDailyMinutes`) and analyses (`reserveAnalysis`: 20 a day per person, 150 for everybody).
- The list and the status never select `transcription` or `dashboard` (`video-read.service.ts`): they are most of a row's weight, and the status is polled.
- A submission runs under an advisory lock per user: debit, video and ledger row commit together, the same link in progress is returned instead of charged again, and at most 3 videos run at a time.
- The function runs in `gru1`, next to the database (`vercel.json`). `Server-Timing` on every answer is the time spent in the API.
- Only `lib/claim-video.ts` and `lib/fail-video.ts` move a video between stages. Each is a conditional UPDATE; whoever gets `false` stops. Nothing else writes `status` or `lastStage`.
- `failVideo` refunds inside the same transaction, once per video, and ignores finished videos. Completion writes nothing to the ledger: the 5 credits of the submission are the price.
- A video untouched for 6 min (30 with a queued job) was abandoned by a killed function: `STALE_AFTER_SECONDS`, the platform's 300 s plus one minute, `pending` included. The next poll settles it (`reapVideo`), and so does the daily sweep when nobody polls (`sweepAbandonedVideos`: up to 50 dead videos failed and refunded, up to 2 waiting analyses finished, never a transcript started). `claimStale` and the sweep's list share one SQL condition.
- A transcript that could not be made fails as `DAILY_CAP_REACHED`, then `NO_SPEECH` (Gemini answered every window and under 3 lines were kept), then `PROVIDER_BUSY` (a 429, a 5xx or no answer from any provider, and YouTube still shows the video), else `ALL_TRANSCRIPT_PROVIDERS_FAILED` (`whyNoTranscript`). The web offers a retry only for the last one.
- Every `fetch` carries a `signal`; `__tests__/outbound-limits.test.ts` fails when one does not.
- `GEMINI_USER_DAILY_MINUTES` and `GEMINI_DAILY_MINUTES_CAP` are reserved in `video_processing_logs` before any paid call. No stored reservation, no call. After the attempt, the seconds of windows Google never heard (every request refused or overloaded) leave the reservation as a negative row dated like it (`releaseDailyMinutes`); a window answered or lost once keeps counting.
- A Gemini window refused for overload (HTTP 5xx) is asked for up to 4 times; an answer that may have been billed is repeated at most once. `RECITATION` (the filter that blocks law read aloud) goes again as two halves.
- Windows still missing are filled from the video's own captions (`assembleTranscript`). Without captions they show as `[trecho sem transcrição]`, up to 10% of the video; above that the captions alone are used, or the video fails with a refund.
- Both steps must fit `maxDuration` (300 s, `vercel.json`).
- Four daily limits and two switches change without a deploy: a row of the table `settings` overrides the environment variable of the same name (`src/config/pipeline-limits.ts`: `GEMINI_DAILY_MINUTES_CAP`, `GEMINI_USER_DAILY_MINUTES`, `ANALYSIS_DAILY_CAP`, `ANALYSIS_USER_DAILY_CAP`, `CAPTIONS_ENABLED`, `PAID_FALLBACK_ENABLED`; nothing else is ever read from it). A cap at 0 is the switch for that work. `refreshSettings` runs at the start of step A, step B and the check of a queued job, so an instance learns of a change at its next step, at most 30 s after its last read. The owner writes rows with `scripts/db-setting.mjs` in the workspace. `MAX_VIDEO_MINUTES` is not overridable: the web states the number.

## Deleting an account

`src/services/account.service.ts`: one transaction, all or nothing, with the locks in the order the rest of the API takes them. Besides the access token it asks for the e-mail typed and for a live session cookie of the same person. What the account had used of today's AI budget stays in `deleted_usage`, which says nothing about whose it was: without it, create, use, delete and repeat would empty the quota. Anything new that points to a person has to be added there. Proved by `scripts/api-account-check.ts` in the workspace.

## Public links

`video_shares`: one open link per video (partial unique index), and a closed one never opens again. Closing writes `revokedAt`, then asks the web to drop its copy (`POST {FRONTEND_URL}/api/shared/<id>/purge`). `blocked` is a takedown: nobody can open a link for that YouTube video again. `share_reports` keeps what visitors send and changes nothing by itself. Proved by `scripts/api-share-check.ts` in the workspace, on a local Postgres.

---

## Credit System

- **Balances move only through `src/lib/ledger.ts`** (`addCredits`, `takeCredits`, `refundVideoCredits`): one SQL statement moves the balance and writes the row. Never read a balance and write a number computed from it, and never `save` a user read earlier. The submission keeps its own conditional debit in its transaction. `__tests__/ledger.test.ts` fails when another file writes either; the races are proved by `scripts/api-credits-check.ts` in the workspace, on a local Postgres.
- What depends on a check (a code's uses, the weekly floor, the referral flag) locks the row it checks, in the transaction that pays.
- Ledger rows are never edited or deleted, except when an account is deleted. `referenceType` is a contract: the web labels the row by it. Balance = 100 + the sum of the person's rows.
- One refund per video: a partial unique index, created by hand in production (`scripts/db-ledger-index.mjs` in the workspace) and declared in the entity with `synchronize: false`.
- Default credits on signup: 100
- Weekly restore floor: `WEEKLY_CREDIT_FLOOR` env var (default 100) — users below floor get topped up, users above are untouched
- Credit cost: 5 per video, debited at submission, refunded on failure
- Referral signup bonus: 10 credits for new user | referrer earns 5 credits after referee's first completed video
- `CreditTransaction.type`: `PURCHASE | SPEND | REFUND | ADMIN_GRANT | ADMIN_DEDUCT | REFERRAL_REWARD`
- `CreditTransaction.status`: `PENDING | COMPLETED | FAILED | CANCELLED`

---

## User Entity — Growth Fields

```typescript
// GitHub integration (the Claimed flags are from before D-010 and unused)
githubUsername: string | null
githubId: string | null
githubStarClaimedWeb: boolean    // star on video-insight-web
githubForkClaimedWeb: boolean    // fork on video-insight-web
githubStarClaimedApi: boolean    // star on video-insight-api
githubForkClaimedApi: boolean    // fork on video-insight-api

// Referral system
referralCode: string | null      // 8-char hex, unique, auto-generated on signup
referredByCode: string | null    // referral code used at signup
referralRewardGranted: boolean   // true once referrer was credited (idempotency guard)
referralCreditsEarned: number    // running total of credits earned from referrals
```

---

## Promo Codes

Redemption is one transaction that locks the code's row first: the checks, the redemption record, `usedCount` and the credits commit together or not at all. "Already redeemed" (409) is asked before inactive, expired and used up (400).

Expiry is checked at redemption time (real-time) AND via daily cron that marks `isActive = false`.

---

## Cron Jobs

| Schedule | Vercel | Docker/local | What |
|---|---|---|---|
| `0 0 * * *` | ✅ (daily, Hobby-compatible) | `node-cron` (every minute in `local.ts`) | The daily clean-up: expired promo codes and sessions, old rows, and the sweep of abandoned videos |
| `0 0 * * 0` | ✅ (weekly) | `node-cron` | Restore credits to weekly floor |

---

## Development

```bash
npm install
npm run dev
npm run build
npm run migration:run
npm run migration:revert
```

The API creates and alters tables only on a local database (`NODE_ENV=development`, a `DB_HOST` of `localhost` or `127.0.0.1`, not on Vercel: `syncsSchema` in `src/config/db.config.ts`). Anywhere else it connects and changes nothing: rehearse what the entities would change with `node scripts/db-schema.mjs --env <file>` from the workspace root, which cannot write. A table change in production is a reviewed script of its own, run with the owner's go before the deploy that needs it.

npm is the only package manager: `package-lock.json` is what CI tests and what Vercel installs (no `yarn.lock`). The Vercel function cannot `require()` a package that is ES modules only, although Node 22 on a developer's machine, `tsx` and jest can: `@fastify/static` 10 asks for `content-disposition` 3, which is one, so `overrides` in `package.json` keeps it at 2 (same `create`, the only function used, and only by `reply.download`, which nothing here calls). Before pushing a dependency change, run `node scripts/api-load-check.mjs` from the workspace root: it loads the compiled server with `--no-experimental-require-module`.

See `.env.example` for required environment variables. New vars added for growth system:

```env
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
CRON_SECRET=
WEEKLY_CREDIT_FLOOR=100
```

Pipeline: `GEMINI_API_KEY`, optional `GEMINI_MODEL`, `MAX_VIDEO_MINUTES`, `GEMINI_USER_DAILY_MINUTES`, `GEMINI_DAILY_MINUTES_CAP`, `VDC_ENABLED`, `SUPADATA_API_KEY`.

---

## Known Bugs

### ✅ Fixed: Emoji corruption from missing UTF-8 charset header
**File:** `src/server.ts` line ~52  
**Issue:** Fastify omits `; charset=utf-8` from `Content-Type: application/json`. Clients misinterpret multi-byte emoji bytes as Latin-1, causing corruption.  
**Fix:** Added `onSend` hook in `server.ts` after `rateLimit` registration that injects `charset=utf-8` on all JSON responses.

### ✅ Fixed: Credit estimation is hardcoded at 5
**File:** `src/services/video-pipeline.service.ts` line ~36  
**Issue:** `const estimatedCredits = 5` — all videos cost 5 credits regardless of duration. CLAUDE.md documents 5 (short) / 8 (medium) / 12–15 (long). Long videos are underpriced; short videos may be overpriced.  
**Fix:** Added `estimateCreditsFromDuration()` helper function that computes credits dynamically: <10 min = 5, 10–30 min = 8, >30 min = 12. Duration is unavailable at submission time, so every video costs 5 until the price is defined by minutes. The later "recalculation" only rewrote the ledger, never the balance, and was removed.

### ✅ Fixed: Referral transactions use `ADMIN_GRANT` type
**File:** `src/services/video-pipeline.service.ts` lines ~513–545  
**Issue:** Referral rewards were credited with `type: ADMIN_GRANT`, making them indistinguishable from admin manual grants in the transaction ledger.  
**Fix:** Added `REFERRAL_REWARD = 'referral_reward'` to the `TransactionType` enum in `CreditTransaction.ts`. Both referral payments (now welcomeReferred and rewardReferrer in credit.service.ts) use it.

### ✅ Fixed: No dedicated rate limit on promo code redeem
**File:** `src/routes/credit.routes.ts` lines ~42–63  
**Issue:** `POST /credits/redeem` only benefits from the global rate limit (100 req/min per IP). Targeted brute-force of short promo codes is feasible if done from multiple IPs.  
**Fix:** `redeem_user` in `src/config/rate-limits.ts`: 5 an hour per user id, counted in Postgres after `authenticate` (T0.10). The first fix (`config.rateLimit` with a `keyGenerator`) ran in `onRequest`, before authentication, so it was keyed by address and lived in the memory of one instance.

### ✅ Fixed: Email format not validated at signup/login
**File:** `src/server.ts` lines ~7, ~31–32  
**Issue:** TypeBox schema accepts any non-empty string as `email`. Malformed addresses are stored in the database.  
**Fix:** Imported `ajv-formats` and registered it as the first AJV plugin in the Fastify config. Now the `format: 'email'` keyword in `auth.schema.ts` is properly validated by AJV.

### ✅ Fixed: `referralCode` schema blocked signup when code wasn't exactly 8 chars
**File:** `src/schemas/auth.schema.ts`  
**Issue:** `referralCode` in `SignupBodySchema` had `minLength: 8, maxLength: 8`. AJV validates schemas before the controller runs, so any `?ref=` param that wasn't exactly 8 characters (e.g. numeric user IDs like `19`, or longer codes) caused a 400 schema validation error before the graceful controller fallback could execute.  
**Fix:** Removed `minLength: 8` constraint; kept only `maxLength: 64`. Invalid codes now reach the controller, which handles them gracefully.

### ✅ Fixed: GitHub fields stripped from profile response by fast-json-stringify
**Files:** `src/schemas/user.schema.ts`, `src/schemas/auth.schema.ts`  
**Issue:** `UserResponseSchema` in both files did not include the GitHub fields (`githubUsername`, `githubStarClaimedWeb`, etc.). Fastify's response serializer (fast-json-stringify) strips fields absent from the TypeBox schema, so clients never received GitHub link status even though the data existed in the DB.  
**Fix:** Added all 5 GitHub fields to both `UserResponseSchema` definitions. Also added missing `credits` field to `auth.schema.ts` (it was stripped from `/auth/signup` and `/auth/login` responses). Commit: `ab3a9c4` + `246271c`.

### ✅ Fixed: No indices on Video and CreditTransaction tables — full table scans
**Files:** `src/entities/Video.ts`, `src/entities/CreditTransaction.ts`  
**Issue:** Every `WHERE userId = ?` query on `videos` and `credit_transactions` performed a full table scan. No `@Index` decorators existed on either entity.  
**Fix:** Added composite indices via class-level `@Index` decorators. `VideoEntity`: `@Index(['userId', 'createdAt'])` and `@Index(['userId', 'status'])`. `CreditTransactionEntity`: `@Index(['userId', 'createdAt'])`. At the time the schema sync created them on the next server start; since T0.4 that happens only on a local database. Commit: `ef56dcd`.

### ✅ Fixed: GET /credits uses offset pagination — degrades with volume
**Files:** `src/services/credit.service.ts`, `src/controllers/credit.controller.ts`, `src/schemas/credit.schema.ts`, `src/routes/credit.routes.ts`  
**Issue:** `LIMIT x OFFSET y` reads and discards `offset` rows before returning results — O(n) cost that degrades as transaction history grows. Also ran a separate `COUNT(*)` query on every request.  
**Fix:** Replaced offset with compound cursor `"createdAt_ISO|id"`. Query uses `WHERE (createdAt < X) OR (createdAt = X AND id < Y)` to handle timestamp collisions. Response now returns `pagination: { nextCursor: string | null, limit: number }` instead of `{ total, limit, offset }`. Cursor is validated (ISO date part + integer id) with graceful ignore on malformed input. Commits: `3f1d8db`, `c1e81eb`, `b853f3b`.

### ✅ Fixed: `onReady` hook timeout when DB is down on cold start
**File:** `src/server.ts`  
**Issue:** `onReady` hook called `initializeConnections()` which retried DB connection up to 5× with 5s delay (25s total). Fastify's default `pluginTimeout` is 10s — DB down → retries exceed timeout → `FST_ERR_HOOK_TIMEOUT`. On Vercel (serverless), this blocked the cold start entirely.  
**Fix:** Moved DB initialization out of `onReady` into a lazy `preHandler` hook. First request triggers `initializeConnections()`; concurrent requests await the same promise (no duplicate init). If DB is unreachable, returns `503 DB_UNAVAILABLE` instead of crashing. Also increased `pluginTimeout` to 60s as a safety net. Reduced `MAX_RETRIES` to 3 and delay to 2s (6s max) — faster fail for Neon which typically wakes in ~1–2s.

### ✅ Fixed: GET /credits transaction history query loads full video blobs — 82s p50
**File:** `src/services/credit.service.ts`  
**Issue:** `leftJoinAndSelect('transaction.video', 'video')` loaded all video columns including `transcription`, `dashboard`, `mindMap`, `summary`, `insights` — multi-KB text blobs for every row. With even a handful of transactions, this pulled megabytes per request. Observed avg 82s, total 164s for 2 calls in Neon query stats.  
**Fix:** Replaced `leftJoinAndSelect` with `leftJoin` + `addSelect(['video.id', 'video.title', 'video.duration', 'video.status'])`. Only 4 columns loaded instead of the full entity.

---

## Known Gaps / Future Work

- **Payment integration** — wallet "Buy Credits" button links to earn-credits section; no payment processor wired (Stripe, etc.).
- **Admin UI** — promo code management is API-only (no dashboard).
- **No WebSocket / real-time push** — video status updates require client polling (`GET /video/:id/status` every 10s).
- **Tests** — `npx jest` needs no database (17 suites). What only a real Postgres can prove (locks, indexes, deletion) runs from the workspace: `scripts/api-*-check.ts`.
- **GET /video has no pagination** — returns all user videos in one query. Acceptable for typical usage but should add cursor pagination if video counts grow significantly.
