const $ = (id) => document.getElementById(id);
const OPEN = new Set(["queued", "running", "retrying"]);
const LABEL = { queued: "Queued", running: "Running", retrying: "Retrying", succeeded: "Done", dead: "Gave up", cancelled: "Cancelled" };
const POLL_MS = 700;
const SHOWN = 24;
/** A line shows at least this much time, so short jobs do not fill the whole width. */
const MIN_SPAN = 14_000;

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null));
  return node;
};

// --- API client

let workspace = JSON.parse(sessionStorage.getItem("workspace") ?? "null");
let creating = null;
/** Difference between the server clock and this one, so running bars match the server's times. */
let skew = 0;

const createWorkspace = async () => {
  const response = await fetch("/v1/workspaces", { method: "POST" });
  const body = await response.json();
  if (!response.ok) throw new Error(body.detail);
  workspace = body;
  sessionStorage.setItem("workspace", JSON.stringify(body));
  jobs = [];
};
const ready = async () => {
  if (workspace && workspace.expiresAt > Date.now() + 5_000) return;
  await (creating ??= createWorkspace().finally(() => (creating = null)));
};

const api = async (method, path, { body, key, show = false, retried = false } = {}) => {
  await ready();
  const headers = { authorization: `Bearer ${workspace.token}` };
  if (body) headers["content-type"] = "application/json";
  if (key) headers["idempotency-key"] = key;
  const started = performance.now();
  const response = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  const ms = Math.round(performance.now() - started);
  const data = await response.json();
  if (response.status === 401 && !retried) {
    workspace = null;
    return api(method, path, { body, key, show, retried: true });
  }
  if (show) showWire({ method, path, body, key, response, data, ms });
  if (!response.ok) throw new Error(data.detail);
  return { data, response };
};

const showWire = ({ method, path, body, key, response, data, ms }) => {
  const lines = [`curl -X ${method} ${location.origin}${path}`, `-H "Authorization: Bearer ${workspace.token.slice(0, 9)}…"`];
  if (key) lines.push(`-H "Idempotency-Key: ${key}"`);
  if (body) lines.push(`-H "Content-Type: application/json"`, `-d '${JSON.stringify(body)}'`);
  $("request").textContent = lines.join(" \\\n  ");
  const kept = ["location", "idempotent-replayed", "x-request-id"].filter((h) => response.headers.has(h)).map((h) => `${h}: ${response.headers.get(h)}`);
  $("response").textContent = [`HTTP ${response.status}  in ${ms} ms`, ...kept, "", JSON.stringify(data, null, 2)].join("\n");
  $("wire-note").hidden = true;
  $("panes").hidden = false;
};

// --- Scenarios

const TYPES = ["email.send", "invoice.create", "report.build"];
let turn = 0;
const nextType = () => TYPES[turn++ % TYPES.length];
const enqueue = (scenario, options = {}) => api("POST", "/v1/jobs", { body: { type: nextType(), scenario }, key: crypto.randomUUID(), show: true, ...options });

const SCENARIOS = [
  { title: "Everything works", text: "One job, one attempt.", run: () => enqueue("ok") },
  { title: "Fail twice", text: "The service it calls is down, then comes back.", run: () => enqueue("flaky") },
  { title: "Crash the worker", text: "It takes the job and never answers.", run: () => enqueue("crash") },
  { title: "Never succeed", text: "After four attempts it stops and waits for you.", run: () => enqueue("broken") },
  {
    title: "Send it three times",
    text: "Same request, same key, as if the network failed.",
    run: async () => {
      const body = { type: nextType(), scenario: "ok" };
      const key = crypto.randomUUID();
      const sent = [];
      for (let i = 0; i < 3; i++) sent.push(await api("POST", "/v1/jobs", { body, key, show: true }));
      say(`3 requests sent, ${new Set(sent.map(({ data }) => data.id)).size} job created.`);
    },
  },
  {
    title: "Flood it",
    text: "Twelve jobs at once. Only three run together.",
    run: async () => {
      await ready();
      await Promise.all(Array.from({ length: 12 }, () => enqueue("ok")));
    },
  },
];

let toast;
const say = (message, isError = false) => {
  toast?.remove();
  toast = el("p", { className: `toast ${isError ? "error" : ""}`, role: "status" }, message);
  document.body.append(toast);
  const mine = toast;
  setTimeout(() => mine.remove(), 5000);
};

const act = async (button, action) => {
  button.disabled = true;
  try {
    await action();
    await refresh();
  } catch (error) {
    say(error.message === "Failed to fetch" ? "Could not reach the API. Check your connection." : error.message, true);
  } finally {
    button.disabled = false;
  }
};

$("scenarios").append(...SCENARIOS.map(({ title, text, run }) => el("button", { type: "button", onclick: (e) => act(e.currentTarget, run) }, el("b", {}, title), el("span", {}, text))));

// --- Board

let jobs = [];
const rows = new Map();

const createRow = (job) => {
  const parts = {
    status: el("span", { className: "status" }),
    track: el("div", { className: "track" }),
    note: el("p", { className: "note" }),
    actions: el("div", { className: "actions" }),
  };
  parts.row = el("li", {}, el("div", { className: "name" }, el("b", {}, job.type), el("code", {}, job.id.slice(4, 12))), parts.track, parts.status, parts.note, parts.actions);
  return parts;
};

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const noteOf = (job, now) => {
  const last = job.attempts.at(-1);
  if (job.status === "queued") return job.attempts.length ? "Back in the queue" : "Waiting for a free worker";
  if (job.status === "running") return job.scenario === "crash" && last.number === 1 ? "Worker is silent. Lease still active" : `Attempt ${last.number}`;
  if (job.status === "retrying") return `${last.error} Next try in ${seconds(Math.max(0, job.nextRunAt - now))}`.replace(/([a-z]) Next/, "$1. Next");
  if (job.status === "dead") return `${last.error}, ${job.attempts.length} times`;
  if (job.status === "succeeded") return `${job.attempts.length} attempt${job.attempts.length > 1 ? "s" : ""}, ${seconds(last.endedAt - job.createdAt)}`;
  return "Cancelled before running";
};

/** Draws the job's history to scale: solid blocks are attempts and the gaps are waits. */
const drawTrack = (track, job, now) => {
  const end = OPEN.has(job.status) ? now : job.updatedAt;
  const span = Math.max(MIN_SPAN, end - job.createdAt);
  const at = (time) => ((time - job.createdAt) / span) * 100;
  const pieces = [];
  let from = job.createdAt;
  for (const a of job.attempts) {
    pieces.push(["wait", from, a.startedAt], [a.outcome, a.startedAt, a.endedAt ?? now]);
    from = a.endedAt ?? now;
  }
  if (job.status === "retrying" || job.status === "queued") pieces.push(["wait", from, now]);
  while (track.childElementCount > pieces.length) track.lastElementChild.remove();
  pieces.forEach(([kind, start, stop], i) => {
    const node = track.children[i] ?? track.appendChild(el("i"));
    node.className = kind;
    node.style.left = `${at(start)}%`;
    node.style.width = `${Math.max(0, at(stop) - at(start))}%`;
  });
};

const drawActions = (parts, job) => {
  if (parts.shown === job.status) return;
  parts.shown = job.status;
  const button = (label, path, body) => el("button", { type: "button", onclick: (e) => act(e.currentTarget, () => api("POST", `/v1/jobs/${job.id}/${path}`, { body, show: true })) }, label);
  parts.actions.replaceChildren(
    ...(job.status === "dead" ? [button("Fix and replay", "replay", { scenario: "ok" })] : []),
    ...(job.status === "retrying" ? [button("Cancel", "cancel")] : []),
  );
};

const draw = () => {
  const now = Date.now() + skew;
  const seen = new Set(jobs.map(({ id }) => id));
  for (const [id, { row }] of rows) if (!seen.has(id)) row.remove(), rows.delete(id);
  jobs.forEach((job, i) => {
    if (!rows.has(job.id)) rows.set(job.id, createRow(job));
    const parts = rows.get(job.id);
    if ($("jobs").children[i] !== parts.row) $("jobs").insertBefore(parts.row, $("jobs").children[i] ?? null);
    parts.status.className = `status ${job.status}`;
    parts.status.textContent = LABEL[job.status];
    parts.note.textContent = noteOf(job, now);
    drawTrack(parts.track, job, now);
    drawActions(parts, job);
  });
  $("empty").hidden = jobs.length > 0;
  const count = (...statuses) => jobs.filter(({ status }) => statuses.includes(status)).length;
  $("summary").textContent = isBusy() ? `${count("running")} running, ${count("queued", "retrying")} waiting` : "";
};

const isBusy = () => jobs.some(({ status }) => OPEN.has(status));
let timer;
let latest = 0;
const refresh = async () => {
  clearTimeout(timer);
  const mine = ++latest;
  try {
    const { data, response } = await api("GET", `/v1/jobs?limit=${SHOWN}`);
    if (mine !== latest) return;
    jobs = data.data;
    skew = Number(response.headers.get("x-server-time") ?? Date.now()) - Date.now();
    draw();
  } finally {
    // Only asks again while something can still change and someone is looking.
    if (mine === latest && isBusy() && !document.hidden) timer = setTimeout(() => refresh().catch(() => {}), POLL_MS);
  }
};

const animate = () => {
  if (isBusy()) draw();
  requestAnimationFrame(animate);
};
requestAnimationFrame(animate);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && isBusy()) refresh().catch(() => {});
});
if (workspace?.expiresAt > Date.now()) refresh().catch(() => {});
