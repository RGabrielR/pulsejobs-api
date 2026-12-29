/** The slice of Durable Object SQL storage the queue needs. Tests back it with node:sqlite. */
export type Sql = { exec(query: string, ...params: (string | number | null)[]): { toArray(): Record<string, unknown>[] } };

export const SCENARIOS = ["ok", "flaky", "broken", "crash"] as const;
export type Scenario = (typeof SCENARIOS)[number];
export const TYPES = ["email.send", "invoice.create", "report.build"] as const;
export type JobType = (typeof TYPES)[number];
export const STATUSES = ["queued", "running", "retrying", "succeeded", "dead", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

export type Attempt = { number: number; startedAt: number; endedAt: number | null; outcome: "running" | "succeeded" | "failed" | "lost"; error: string | null };
export type Job = {
  id: string;
  type: JobType;
  scenario: Scenario;
  status: Status;
  createdAt: number;
  updatedAt: number;
  nextRunAt: number | null;
  attempts: Attempt[];
};
type Row = { seq: number; id: string; type: JobType; scenario: Scenario; status: Status; created: number; updated: number; next: number | null; budget: number };

export const CONCURRENCY = 3;
export const MAX_ATTEMPTS = 4;
/** A worker must finish or renew within this time; otherwise its job goes back to the queue. */
export const LEASE_MS = 4_000;
export const MAX_OPEN = 60;
export const MAX_STORED = 300;
const BACKOFF_MS = 1_000;

/** Exponential backoff, with ±20% jitter so jobs that failed together do not retry together. */
export const backoff = (failures: number, random: number) => Math.round(BACKOFF_MS * 2 ** (failures - 1) * (0.8 + 0.4 * random));

export class QueueError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * A durable job queue on SQLite. Every step is a row change plus "wake me up at this time",
 * so nothing is lost if the process is evicted between steps.
 */
export class Queue {
  private readonly sql: Sql;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly newId: () => string;

  constructor(
    sql: Sql,
    now: () => number = Date.now,
    random: () => number = Math.random,
    newId: () => string = () => `job_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
  ) {
    this.sql = sql;
    this.now = now;
    this.random = random;
    this.newId = newId;
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS jobs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL,
        scenario TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, next INTEGER, budget INTEGER NOT NULL)`,
      "CREATE INDEX IF NOT EXISTS jobs_due ON jobs (status, next)",
      `CREATE TABLE IF NOT EXISTS attempts (job TEXT NOT NULL, number INTEGER NOT NULL, started INTEGER NOT NULL, ended INTEGER,
        outcome TEXT NOT NULL, error TEXT, PRIMARY KEY (job, number))`,
      "CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, body TEXT NOT NULL, job TEXT NOT NULL)",
    ]) this.sql.exec(statement);
  }

  /** The same key and body always give back the same job. The same key with another body is a client bug. */
  enqueue(type: JobType, scenario: Scenario, key: string | null): { job: Job; replayed: boolean } {
    const body = JSON.stringify([type, scenario]);
    if (key) {
      const [seen] = this.rows<{ body: string; job: string }>("SELECT body, job FROM idempotency WHERE key = ?", key);
      if (seen && seen.body !== body) throw new QueueError(422, "idempotency_key_reused", "This Idempotency-Key was already used with a different body.");
      if (seen) return { job: this.get(seen.job), replayed: true };
    }
    const [{ open, stored }] = this.rows<{ open: number; stored: number }>(
      "SELECT COUNT(*) AS stored, COALESCE(SUM(status IN ('queued', 'running', 'retrying')), 0) AS open FROM jobs",
    );
    if (open >= MAX_OPEN || stored >= MAX_STORED) throw new QueueError(429, "queue_full", "This workspace is full. Wait for jobs to finish or start a new one.");

    const id = this.newId();
    const now = this.now();
    this.sql.exec("INSERT INTO jobs (id, type, scenario, status, created, updated, next, budget) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)", id, type, scenario, now, now, now, MAX_ATTEMPTS);
    if (key) this.sql.exec("INSERT INTO idempotency VALUES (?, ?, ?)", key, body, id);
    return { job: this.get(id), replayed: false };
  }

  get(id: string): Job {
    const [row] = this.rows<Row>("SELECT * FROM jobs WHERE id = ?", id);
    if (!row) throw new QueueError(404, "job_not_found", "There is no job with that id in this workspace.");
    return this.hydrate([row])[0];
  }

  /** Newest first. The cursor is the last sequence number seen, so new jobs never shift the pages. */
  list({ status, before, limit }: { status?: Status; before?: number; limit: number }): { jobs: Job[]; next: number | null } {
    const rows = this.rows<Row>(
      "SELECT * FROM jobs WHERE (? IS NULL OR status = ?) AND seq < ? ORDER BY seq DESC LIMIT ?",
      status ?? null, status ?? null, before ?? Number.MAX_SAFE_INTEGER, limit + 1,
    );
    const page = rows.slice(0, limit);
    return { jobs: this.hydrate(page), next: rows.length > limit ? page[page.length - 1].seq : null };
  }

  cancel(id: string): Job {
    const { status } = this.get(id);
    if (status !== "queued" && status !== "retrying") throw new QueueError(409, "not_cancellable", `A ${status} job cannot be cancelled.`);
    this.move(id, "cancelled", null);
    return this.get(id);
  }

  /** Puts a dead job back in the queue with a fresh budget, keeping its history. */
  replay(id: string, scenario?: Scenario): Job {
    const job = this.get(id);
    if (job.status !== "dead") throw new QueueError(409, "not_replayable", `Only dead jobs can be replayed. This one is ${job.status}.`);
    this.sql.exec("UPDATE jobs SET budget = ?, scenario = ? WHERE id = ?", job.attempts.length + MAX_ATTEMPTS, scenario ?? job.scenario, id);
    this.move(id, "queued", this.now());
    return this.get(id);
  }

  /** Does everything that is due. Returns when to run again, or null if there is nothing left. */
  tick(): number | null {
    const now = this.now();
    for (const row of this.rows<Row>("SELECT * FROM jobs WHERE status = 'running' AND next <= ? ORDER BY next, seq", now)) this.finish(row, now);

    const [{ running }] = this.rows<{ running: number }>("SELECT COUNT(*) AS running FROM jobs WHERE status = 'running'");
    const due = this.rows<Row>(
      "SELECT * FROM jobs WHERE status IN ('queued', 'retrying') AND next <= ? ORDER BY next, seq LIMIT ?", now, Math.max(0, CONCURRENCY - running),
    );
    for (const row of due) this.start(row, now);
    return this.nextWake();
  }

  nextWake(): number | null {
    const [{ busy }] = this.rows<{ busy: number }>("SELECT COUNT(*) AS busy FROM jobs WHERE status = 'running'");
    // With every slot taken, only a running job can make progress possible.
    const states = busy >= CONCURRENCY ? "'running'" : "'running', 'queued', 'retrying'";
    const [{ next }] = this.rows<{ next: number | null }>(`SELECT MIN(next) AS next FROM jobs WHERE status IN (${states})`);
    return next;
  }

  private start(row: Row, now: number) {
    const [{ made }] = this.rows<{ made: number }>("SELECT COUNT(*) AS made FROM attempts WHERE job = ?", row.id);
    this.sql.exec("INSERT INTO attempts VALUES (?, ?, ?, NULL, 'running', NULL)", row.id, made + 1, now);
    // The work itself is simulated: it takes a moment and ends as the scenario says.
    const crashes = row.scenario === "crash" && made === 0;
    this.move(row.id, "running", now + (crashes ? LEASE_MS : Math.round(600 + 700 * this.random())));
  }

  private finish(row: Row, now: number) {
    const [{ number }] = this.rows<{ number: number }>("SELECT MAX(number) AS number FROM attempts WHERE job = ?", row.id);
    const failure =
      row.scenario === "crash" && number === 1 ? { outcome: "lost", error: "Worker stopped responding. Its lease expired." }
      : row.scenario === "flaky" && number <= 2 ? { outcome: "failed", error: "503 from upstream" }
      : row.scenario === "broken" ? { outcome: "failed", error: "Template not found" }
      : null;
    this.sql.exec("UPDATE attempts SET ended = ?, outcome = ?, error = ? WHERE job = ? AND number = ?", now, failure?.outcome ?? "succeeded", failure?.error ?? null, row.id, number);

    if (!failure) this.move(row.id, "succeeded", null);
    else if (number >= row.budget) this.move(row.id, "dead", null);
    else this.move(row.id, "retrying", now + backoff(number - (row.budget - MAX_ATTEMPTS), this.random()));
  }

  private move(id: string, status: Status, next: number | null) {
    this.sql.exec("UPDATE jobs SET status = ?, next = ?, updated = ? WHERE id = ?", status, next, this.now(), id);
  }

  private hydrate(rows: Row[]): Job[] {
    if (!rows.length) return [];
    const attempts = new Map<string, Attempt[]>(rows.map(({ id }) => [id, []]));
    for (const a of this.rows<{ job: string; number: number; started: number; ended: number | null; outcome: Attempt["outcome"]; error: string | null }>(
      `SELECT * FROM attempts WHERE job IN (${rows.map(() => "?").join(", ")}) ORDER BY number`, ...rows.map(({ id }) => id),
    )) attempts.get(a.job)!.push({ number: a.number, startedAt: a.started, endedAt: a.ended, outcome: a.outcome, error: a.error });
    return rows.map((r) => ({
      id: r.id, type: r.type, scenario: r.scenario, status: r.status, createdAt: r.created, updatedAt: r.updated,
      nextRunAt: r.status === "queued" || r.status === "retrying" ? r.next : null, attempts: attempts.get(r.id)!,
    }));
  }

  private rows<T>(query: string, ...params: (string | number | null)[]) {
    return this.sql.exec(query, ...params).toArray() as T[];
  }
}
