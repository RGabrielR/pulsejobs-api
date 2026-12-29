import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, it } from "node:test";
import { backoff, CONCURRENCY, LEASE_MS, MAX_ATTEMPTS, MAX_OPEN, Queue, QueueError, type Scenario, type Sql } from "../src/queue.ts";

let clock: number;
let queue: Queue;
let sql: Sql;
let ids: number;

const open = () => new Queue(sql, () => clock, () => 0.5, () => `job_${++ids}`);
const add = (scenario: Scenario, key: string | null = null) => queue.enqueue("email.send", scenario, key).job.id;
const code = (expected: string) => (error: unknown) => error instanceof QueueError && error.code === expected;

/** Plays the alarm: jumps to each wake-up time until there is nothing left to do. */
const drain = (onTick = () => {}) => {
  for (let i = 0; i < 1000; i++) {
    const next = queue.tick();
    onTick();
    if (next === null) return;
    assert.ok(next > clock, "the queue asked to wake up in the past");
    clock = next;
  }
  assert.fail("the queue never settled");
};

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  sql = { exec: (query, ...params) => run(db, query, params) };
  clock = 1_000_000;
  ids = 0;
  queue = open();
});
const run = (db: DatabaseSync, query: string, params: (string | number | null)[]) => {
  const rows = db.prepare(query).all(...params) as Record<string, unknown>[];
  return { toArray: () => rows };
};

describe("queue", () => {
  it("runs a job once when it works", () => {
    const id = add("ok");
    drain();
    const { status, attempts, nextRunAt } = queue.get(id);
    assert.deepEqual([status, attempts.length, attempts[0].outcome, nextRunAt], ["succeeded", 1, "succeeded", null]);
  });

  it("retries a flaky job with growing waits until it works", () => {
    const id = add("flaky");
    drain();
    const { status, attempts } = queue.get(id);
    assert.deepEqual([status, attempts.map((a) => a.outcome)], ["succeeded", ["failed", "failed", "succeeded"]]);
    assert.deepEqual([attempts[1].startedAt - attempts[0].endedAt!, attempts[2].startedAt - attempts[1].endedAt!], [1000, 2000]);
  });

  it("stops after the last attempt, then replays with a fresh budget and its history", () => {
    const id = add("broken");
    drain();
    assert.deepEqual([queue.get(id).status, queue.get(id).attempts.length], ["dead", MAX_ATTEMPTS]);
    queue.replay(id);
    drain();
    assert.deepEqual([queue.get(id).status, queue.get(id).attempts.length], ["dead", MAX_ATTEMPTS * 2]);
    queue.replay(id, "ok");
    drain();
    assert.deepEqual([queue.get(id).status, queue.get(id).attempts.length], ["succeeded", MAX_ATTEMPTS * 2 + 1]);
  });

  it("recovers a job whose worker crashed once the lease expires", () => {
    const id = add("crash");
    drain();
    const { status, attempts } = queue.get(id);
    assert.deepEqual([status, attempts.map((a) => a.outcome)], ["succeeded", ["lost", "succeeded"]]);
    assert.equal(attempts[0].endedAt! - attempts[0].startedAt, LEASE_MS);
  });

  it("never runs more than the allowed jobs at once, in order of arrival", () => {
    const all = Array.from({ length: 12 }, () => add("ok"));
    let most = 0;
    drain(() => (most = Math.max(most, queue.list({ status: "running", limit: 50 }).jobs.length)));
    assert.equal(most, CONCURRENCY);
    const starts = all.map((id) => queue.get(id).attempts[0].startedAt);
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
  });

  it("keeps going where it was if the process restarts halfway", () => {
    const id = add("flaky");
    clock = queue.tick()!;
    queue = open();
    drain();
    assert.equal(queue.get(id).status, "succeeded");
  });
});

describe("requests", () => {
  it("creates one job for a repeated key and rejects the key with another body", () => {
    const first = queue.enqueue("email.send", "ok", "k1");
    const again = queue.enqueue("email.send", "ok", "k1");
    assert.deepEqual([first.replayed, again.replayed, again.job.id], [false, true, first.job.id]);
    assert.equal(queue.list({ limit: 50 }).jobs.length, 1);
    assert.throws(() => queue.enqueue("email.send", "broken", "k1"), code("idempotency_key_reused"));
  });

  it("pages without repeating or skipping when new jobs arrive", () => {
    const all = Array.from({ length: 5 }, () => add("ok"));
    const first = queue.list({ limit: 2 });
    add("ok");
    const second = queue.list({ limit: 2, before: first.next! });
    const third = queue.list({ limit: 2, before: second.next! });
    assert.deepEqual([...first.jobs, ...second.jobs, ...third.jobs].map(({ id }) => id), all.reverse());
    assert.equal(third.next, null);
  });

  it("only cancels waiting jobs and only replays dead ones", () => {
    const waiting = add("ok");
    assert.throws(() => queue.replay(waiting), code("not_replayable"));
    assert.equal(queue.cancel(waiting).status, "cancelled");
    assert.throws(() => queue.cancel(waiting), code("not_cancellable"));
    const running = add("ok");
    queue.tick();
    assert.throws(() => queue.cancel(running), code("not_cancellable"));
    assert.throws(() => queue.get("job_nope"), code("job_not_found"));
  });

  it("limits how much one workspace can hold", () => {
    for (let i = 0; i < MAX_OPEN; i++) add("ok");
    assert.throws(() => add("ok"), code("queue_full"));
  });

  it("spreads retries around the exponential curve", () => {
    assert.deepEqual([backoff(1, 0), backoff(1, 1), backoff(3, 0.5)], [800, 1200, 4000]);
  });
});
