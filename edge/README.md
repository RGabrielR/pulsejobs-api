# PulseJobs edge

A durable job queue with a public API and a live console: <https://pulsejobs.gabrielalabi.site>

Pick a failure in the console (a flaky service, a crashed worker, a repeated request) and watch the queue recover. The work is simulated. The queue, leases, retries and storage are real.

## Design

- **One Durable Object per workspace.** Each visitor gets a private queue in SQLite, so there is no shared state to lock. Its alarm is the worker loop, and it deletes itself after an hour.
- **Write first, answer later.** `POST /v1/jobs` returns 202 only after the job is stored.
- **Leases.** A running job must finish within four seconds. If its worker disappears, the job goes back to the queue. Delivery is at least once.
- **Retries.** Exponential backoff with ±20% jitter, four attempts, then a dead letter that can be replayed with its history.
- **Idempotency.** The same `Idempotency-Key` and body return the same job. The same key with another body is a 422.
- **Cursor paging.** Pages do not shift when new jobs arrive.
- **Limits.** Per-IP rate limits, 60 open jobs per workspace and 4 KB bodies. The API never calls URLs supplied by users.
- **Errors.** One shape, `application/problem+json` (RFC 9457), and an `x-request-id` in every response and log line.

`src/queue.ts` holds all the queue rules and knows nothing about Cloudflare. Tests run it against `node:sqlite` with a fake clock.

## Use

```bash
npm install
npm test
npm run dev
npm run deploy   # needs CLOUDFLARE_ACCOUNT_ID
```

API reference: `/docs`. OpenAPI 3.1: `/openapi.json`.
