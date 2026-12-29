import { openapi } from "./openapi.ts";
import { SCENARIOS, STATUSES, TYPES, type Scenario, type Status } from "./queue.ts";
import type { Result, Workspace } from "./workspace.ts";
export { Workspace } from "./workspace.ts";

type Env = { WORKSPACE: DurableObjectNamespace<Workspace>; REQUESTS: RateLimit; WORKSPACES: RateLimit };

const MAX_BODY = 4_096;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}) {
    super(message);
  }
}

/** RFC 9457: every error has the same shape. */
const problem = ({ status, code, message, headers }: HttpError, instance: string) =>
  Response.json({ type: `/docs#${code}`, title: code, status, detail: message, instance }, { status, headers: { ...headers, "content-type": "application/problem+json" } });

const unwrap = <T>(result: Result<T>): T => {
  if (result.ok) return result.value;
  throw new HttpError(result.status, result.code, result.message, result.status === 401 ? { "www-authenticate": "Bearer" } : {});
};

const oneOf = <T extends string>(options: readonly T[], value: unknown, field: string): T => {
  if (options.includes(value as T)) return value as T;
  throw new HttpError(422, "invalid_field", `"${field}" must be one of: ${options.join(", ")}.`);
};

const readBody = async (request: Request): Promise<Record<string, unknown>> => {
  // Counted while reading: content-length can be missing or false.
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    if ((size += chunk.byteLength) > MAX_BODY) throw new HttpError(413, "body_too_large", `The body must be ${MAX_BODY} bytes or less.`);
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(await new Blob(chunks).text());
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {}
  throw new HttpError(400, "invalid_json", "The body must be a JSON object.");
};

const route = async (request: Request, env: Env): Promise<Response> => {
  const url = new URL(request.url);
  const [, version, resource, id, action] = url.pathname.split("/");
  const operation = `${request.method} ${[version, resource, id && ":id", action].filter(Boolean).join("/")}`;
  const ip = request.headers.get("cf-connecting-ip") ?? "local";

  if (operation === "GET openapi.json") return Response.json(openapi(url.origin), { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
  if (!(await env.REQUESTS.limit({ key: ip })).success) throw new HttpError(429, "rate_limited", "Too many requests. Try again in a minute.", { "retry-after": "60" });

  if (operation === "POST v1/workspaces") {
    if (!(await env.WORKSPACES.limit({ key: ip })).success) throw new HttpError(429, "rate_limited", "Too many workspaces. Try again in a minute.", { "retry-after": "60" });
    const token = `pj_${[...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const expiresAt = await env.WORKSPACE.getByName(token).create();
    return Response.json({ token, expiresAt }, { status: 201 });
  }

  const token = request.headers.get("authorization")?.match(/^Bearer (pj_[0-9a-f]{48})$/)?.[1];
  const known = ["GET v1/jobs", "POST v1/jobs", "GET v1/jobs/:id", "POST v1/jobs/:id/cancel", "POST v1/jobs/:id/replay"];
  if (!known.includes(operation)) {
    const allowed = known.filter((o) => o.split(" ")[1] === operation.split(" ")[1]).map((o) => o.split(" ")[0]);
    if (allowed.length) throw new HttpError(405, "method_not_allowed", `Use ${allowed.join(" or ")} here.`, { allow: allowed.join(", ") });
    throw new HttpError(404, "route_not_found", "There is nothing at this path. See /openapi.json.");
  }
  if (!token) throw new HttpError(401, "missing_token", "Send the workspace token as: Authorization: Bearer pj_…", { "www-authenticate": "Bearer" });
  const workspace = env.WORKSPACE.getByName(token);

  switch (operation) {
    case "POST v1/jobs": {
      const key = request.headers.get("idempotency-key");
      if (key !== null && !/^[\x21-\x7e]{1,128}$/.test(key)) throw new HttpError(400, "invalid_idempotency_key", "Idempotency-Key must be 1 to 128 visible ASCII characters.");
      const body = await readBody(request);
      const { job, replayed } = unwrap(await workspace.enqueue(oneOf(TYPES, body.type, "type"), oneOf(SCENARIOS, body.scenario ?? "ok", "scenario"), key));
      // 202: accepted and durable, not done yet. Location says where to follow it.
      return Response.json(job, { status: 202, headers: { location: `/v1/jobs/${job.id}`, "idempotent-replayed": String(replayed) } });
    }
    case "GET v1/jobs": {
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const cursor = url.searchParams.get("cursor");
      const status = url.searchParams.get("status");
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(422, "invalid_field", '"limit" must be a whole number from 1 to 50.');
      if (cursor !== null && !/^\d{1,15}$/.test(cursor)) throw new HttpError(422, "invalid_field", '"cursor" must be the nextCursor of a previous page.');
      const page = unwrap(await workspace.list({ limit, before: cursor ? Number(cursor) : undefined, status: status ? oneOf<Status>(STATUSES, status, "status") : undefined }));
      return Response.json({ data: page.jobs, nextCursor: page.next === null ? null : String(page.next) });
    }
    case "GET v1/jobs/:id": {
      const job = unwrap(await workspace.get(id));
      const etag = `"${job.updatedAt}-${job.attempts.length}-${job.status}"`;
      return request.headers.get("if-none-match") === etag ? new Response(null, { status: 304, headers: { etag } }) : Response.json(job, { headers: { etag } });
    }
    case "POST v1/jobs/:id/cancel":
      return Response.json(unwrap(await workspace.cancel(id)));
    default: {
      const { scenario } = await readBody(request);
      const chosen: Scenario | undefined = scenario === undefined ? undefined : oneOf(SCENARIOS, scenario, "scenario");
      return Response.json(unwrap(await workspace.replay(id, chosen)), { status: 202, headers: { location: `/v1/jobs/${id}` } });
    }
  }
};

export default {
  async fetch(request, env): Promise<Response> {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const { pathname } = new URL(request.url);
    let response: Response;
    let failure: string | undefined;
    try {
      response = await route(request, env);
    } catch (error) {
      if (!(error instanceof HttpError)) failure = String(error);
      response = problem(error instanceof HttpError ? error : new HttpError(500, "internal", "Something failed on our side. Quote the x-request-id if you report it."), pathname);
    }
    response.headers.set("x-request-id", requestId);
    // Lets clients draw running jobs without trusting their own clock.
    response.headers.set("x-server-time", String(Date.now()));
    response.headers.set("x-content-type-options", "nosniff");
    if (!response.headers.has("cache-control")) response.headers.set("cache-control", "no-store");
    console.log(JSON.stringify({ requestId, method: request.method, path: pathname, status: response.status, ms: Date.now() - started, error: failure }));
    return response;
  },
} satisfies ExportedHandler<Env>;
