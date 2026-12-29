import { MAX_ATTEMPTS, SCENARIOS, STATUSES, TYPES } from "./queue.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object, description: string, headers?: object) => ({ description, ...(headers ? { headers } : {}), content: { "application/json": { schema } } });
const text = { type: "string" };
const time = { type: "integer", description: "Unix time in milliseconds." };
const problem = { description: "Any error, as RFC 9457 problem details.", content: { "application/problem+json": { schema: ref("Problem") } } };
const id = { name: "id", in: "path", required: true, schema: text };
const location = { Location: { description: "Where to follow the job.", schema: text } };

/** Enums come from the queue itself, so the document cannot drift from what the code accepts. */
export const openapi = (origin: string) => ({
  openapi: "3.1.0",
  info: { title: "PulseJobs API", version: "2.0.0", description: "A durable job queue with retries, leases, idempotent writes and dead-letter replay. Work is simulated; the queue is real." },
  servers: [{ url: origin }],
  security: [{ workspace: [] }],
  paths: {
    "/v1/workspaces": { post: { summary: "Create a private workspace", description: "Returns a token that lasts one hour. Its data is then deleted.", security: [], responses: { 201: json(ref("Workspace"), "Created"), default: problem } } },
    "/v1/jobs": {
      post: {
        summary: "Enqueue a job",
        parameters: [{ name: "Idempotency-Key", in: "header", schema: { type: "string", maxLength: 128 }, description: "Retrying with the same key and body returns the original job." }],
        requestBody: { required: true, content: { "application/json": { schema: ref("NewJob") } } },
        responses: { 202: json(ref("Job"), "Accepted and stored", { ...location, "Idempotent-Replayed": { schema: { type: "boolean" } } }), default: problem },
      },
      get: {
        summary: "List jobs, newest first",
        parameters: [
          { name: "status", in: "query", schema: { enum: STATUSES } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 20 } },
          { name: "cursor", in: "query", schema: text, description: "nextCursor from the previous page." },
        ],
        responses: { 200: json({ type: "object", required: ["data", "nextCursor"], properties: { data: { type: "array", items: ref("Job") }, nextCursor: { type: ["string", "null"] } } }, "One page"), default: problem },
      },
    },
    "/v1/jobs/{id}": { get: { summary: "Get a job", description: "Supports If-None-Match, so polling an unchanged job costs an empty 304.", parameters: [id], responses: { 200: json(ref("Job"), "The job and every attempt"), 304: { description: "Not modified" }, default: problem } } },
    "/v1/jobs/{id}/cancel": { post: { summary: "Cancel a job that is waiting", parameters: [id], responses: { 200: json(ref("Job"), "Cancelled"), default: problem } } },
    "/v1/jobs/{id}/replay": { post: { summary: "Replay a dead job", description: `Gives it ${MAX_ATTEMPTS} more attempts and keeps its history.`, parameters: [id], requestBody: { content: { "application/json": { schema: { type: "object", properties: { scenario: { enum: SCENARIOS } } } } } }, responses: { 202: json(ref("Job"), "Queued again", location), default: problem } } },
  },
  components: {
    securitySchemes: { workspace: { type: "http", scheme: "bearer" } },
    schemas: {
      Workspace: { type: "object", required: ["token", "expiresAt"], properties: { token: text, expiresAt: time } },
      NewJob: { type: "object", required: ["type"], properties: { type: { enum: TYPES }, scenario: { enum: SCENARIOS, default: "ok", description: "How the simulated work behaves." } } },
      Job: {
        type: "object",
        required: ["id", "type", "scenario", "status", "createdAt", "updatedAt", "nextRunAt", "attempts"],
        properties: { id: text, type: { enum: TYPES }, scenario: { enum: SCENARIOS }, status: { enum: STATUSES }, createdAt: time, updatedAt: time, nextRunAt: { type: ["integer", "null"] }, attempts: { type: "array", items: ref("Attempt") } },
      },
      Attempt: { type: "object", required: ["number", "startedAt", "endedAt", "outcome", "error"], properties: { number: { type: "integer" }, startedAt: time, endedAt: { type: ["integer", "null"] }, outcome: { enum: ["running", "succeeded", "failed", "lost"] }, error: { type: ["string", "null"] } } },
      Problem: { type: "object", required: ["type", "title", "status", "detail", "instance"], properties: { type: text, title: text, status: { type: "integer" }, detail: text, instance: text } },
    },
  },
});
