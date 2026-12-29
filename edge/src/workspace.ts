import { DurableObject } from "cloudflare:workers";
import { Queue, QueueError, type Job, type JobType, type Scenario, type Status } from "./queue.ts";

export const TTL_MS = 60 * 60_000;
export type Result<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

/** One visitor's private queue. Its alarm is the worker loop, and it deletes itself after an hour. */
export class Workspace extends DurableObject {
  private queue?: Queue;

  async create(): Promise<number> {
    const expiresAt = Date.now() + TTL_MS;
    this.ctx.storage.kv.put("expiresAt", expiresAt);
    await this.schedule();
    return expiresAt;
  }

  enqueue(type: JobType, scenario: Scenario, key: string | null): Promise<Result<{ job: Job; replayed: boolean }>> {
    return this.write((queue) => queue.enqueue(type, scenario, key));
  }
  cancel(id: string): Promise<Result<Job>> {
    return this.write((queue) => queue.cancel(id));
  }
  replay(id: string, scenario?: Scenario): Promise<Result<Job>> {
    return this.write((queue) => queue.replay(id, scenario));
  }
  get(id: string): Result<Job> {
    return this.run((queue) => queue.get(id));
  }
  list(query: { status?: Status; before?: number; limit: number }): Result<{ jobs: Job[]; next: number | null }> {
    return this.run((queue) => queue.list(query));
  }

  async alarm() {
    if (Date.now() >= (this.expiresAt() ?? 0)) return this.ctx.storage.deleteAll();
    this.ctx.storage.transactionSync(() => this.open().tick());
    await this.schedule();
  }

  private expiresAt() {
    return this.ctx.storage.kv.get<number>("expiresAt");
  }
  private open() {
    return (this.queue ??= new Queue(this.ctx.storage.sql as never));
  }

  private async write<T>(action: (queue: Queue) => T): Promise<Result<T>> {
    const result = this.run(action);
    if (result.ok) await this.schedule();
    return result;
  }

  private run<T>(action: (queue: Queue) => T): Result<T> {
    // Checked before touching SQL, so guessing tokens never creates storage.
    if (Date.now() >= (this.expiresAt() ?? 0)) return { ok: false, status: 401, code: "invalid_token", message: "This token is unknown or has expired. Create a new workspace." };
    try {
      return { ok: true, value: this.ctx.storage.transactionSync(() => action(this.open())) };
    } catch (error) {
      if (error instanceof QueueError) return { ok: false, status: error.status, code: error.code, message: error.message };
      throw error;
    }
  }

  private async schedule() {
    await this.ctx.storage.setAlarm(Math.min(this.open().nextWake() ?? Infinity, this.expiresAt() ?? Date.now()));
  }
}
