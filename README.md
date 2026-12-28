# SummaryVideos API

Turns the link of a YouTube video into a transcript, a summary and points that can be checked against what was said. It serves [summaryvideos.com](https://summaryvideos.com); the site lives in [video-insight-web](https://github.com/joaorjoaquim/video-insight-web).

Fastify 5, TypeScript, TypeORM and Postgres, on Vercel functions next to the database.

## From a link to a summary

```mermaid
flowchart TD
  L[POST /video] --> T{One transaction}
  T --> |charge, create, ledger| A[Step A: transcript]
  A --> R{Already processed for somebody?}
  R --> |yes| C[Copy it, nothing is paid again]
  R --> |no| G[Gemini, windows of 5 minutes in parallel]
  G --> |holes| S[Supadata captions]
  G --> B[Step B: analysis]
  S --> B
  B --> O[Outline of the whole] --> P[Points of each part, in parallel]
  P --> Q{Quote found in the transcript?}
  Q --> |no| X[Point dropped]
  Q --> |yes| D[(Postgres)]
```

A 63-minute lecture went from link to summary in 52 seconds, measured in production in December 2026.

## What was hard, and how it is solved

| problem | solution | where |
|---|---|---|
| Models invent | A point goes out only if its quote is in the transcript, and the quote shown is the transcript's own text. No time is ever estimated | `src/services/analysis` |
| Functions die halfway | Every stage is claimed by a conditional `UPDATE`; whoever gets nothing stops. What was abandoned is settled, with a refund, by the next poll | `src/lib/claim-video.ts`, `fail-video.ts` |
| Paid calls can run away | Minutes and analyses are reserved in the database before each call, per person and for everybody. No reservation, no call | `src/services/transcript-providers/daily-cap.ts` |
| Two tabs refresh at once and one falls | The next refresh token is derived from the current one, under a lock per person: both get the same. Presented again a minute later, it ends the whole session | `src/services/auth.service.ts` |
| Somebody signs in with an e-mail that is not theirs | State and PKCE tied to the browser, and an e-mail the provider does not confirm never opens an account | `src/lib/oauth-transaction.ts` |
| A public link leaks something | The public answer is built field by field, never by removing fields | `src/services/share.service.ts` |
| Delete the account to get the quota back | The account goes whole, and what it used of the day stays counted with nothing about whose it was | `src/services/account.service.ts` |

## Run it

Node 22 and a local Postgres.

```bash
npm install
cp .env.example .env   # each variable is explained there
npm run dev            # http://localhost:5000, docs in /docs
npx jest               # no database needed
```

The first start creates the tables, but only on a local database (`NODE_ENV=development` and a `DB_HOST` of `localhost` or `127.0.0.1`); anywhere else the API connects and changes nothing. Without `GEMINI_API_KEY` the pipeline goes straight to existing captions.

Endpoints, entities, credit rules and conventions: [CLAUDE.md](CLAUDE.md). Types and tests are checked on every push.

## License

MIT
