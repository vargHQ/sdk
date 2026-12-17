/**
 * varg.mjs: a small client for the varg REST API (https://api.varg.ai/v2).
 *
 * No dependencies. Runs unchanged on Node.js 18+ and Bun (global fetch only).
 * Copy this file next to your script; the numbered examples in this folder use it.
 *
 *   VARG_API_KEY   required. Create one at https://varg.ai/dashboard/api
 *   VARG_BASE_URL  optional. Default: https://api.varg.ai/v2
 */
import { randomUUID } from "node:crypto";

const baseUrl = () =>
  (process.env.VARG_BASE_URL || "https://api.varg.ai/v2").replace(/\/+$/, "");
/** Nothing more happens to a job in one of these states until you act. */
const SETTLED = new Set([
  "completed",
  "failed",
  "cancelled",
  "awaiting_confirmation",
]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Progress goes to stderr, so stdout carries only the result. */
export const log = (message) => console.error(`[varg] ${message}`);

/** An API error (`status`, `code`, `details`) or a job that did not complete (`jobId`). */
export class VargError extends Error {
  constructor(message, { status, code, details, jobId, retryAfter } = {}) {
    super(message);
    this.name = "VargError";
    this.status = status; // HTTP status, when the API answered
    this.code = code; // e.g. "insufficient_balance", "model_not_found"
    this.details = details;
    this.jobId = jobId;
    this.retryAfter = retryAfter; // seconds, from the Retry-After header
  }
}

/** A read or a resend is worth another try: no answer at all, 429, or 5xx. */
const isTransient = (err) =>
  !(err instanceof VargError) || err.status === 429 || err.status >= 500;

/** One HTTP call. Returns the parsed JSON body, throws VargError on a non-2xx answer. */
export async function api(method, path, body, headers = {}) {
  const key = process.env.VARG_API_KEY;
  if (!key) {
    throw new VargError(
      "VARG_API_KEY is not set. Create a key at https://varg.ai/dashboard/api and run again with VARG_API_KEY=<key>.",
      { code: "missing_api_key" },
    );
  }
  const res = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  /** @type {any} */
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {}
  if (res.ok) return data;
  // Errors are { error: { code, message, details } }; POST /estimate answers flat.
  const error = data.error ?? data;
  const topUp = error.details?.top_up_url;
  throw new VargError(
    `${error.code ?? "http_error"} (HTTP ${res.status}): ${error.message ?? text.slice(0, 200)}${topUp ? ` Top up: ${topUp}` : ""}`,
    {
      status: res.status,
      code: error.code,
      details: error.details,
      jobId: error.details?.job_id,
      retryAfter: Number(res.headers.get("retry-after")) || undefined,
    },
  );
}

/**
 * Start a job: POST /image, /video, /music, /speech, /ffmpeg ...
 * Every create carries an Idempotency-Key. If the request dies before an
 * answer arrives, it is sent once more with the SAME key: the API then
 * returns the first job instead of starting (and charging) a second one.
 */
export async function createJob(path, body, { idempotencyKey } = {}) {
  const headers = { "Idempotency-Key": idempotencyKey ?? randomUUID() };
  try {
    return await api("POST", path, body, headers);
  } catch (err) {
    if (!isTransient(err)) throw err;
    log(
      `POST ${path} failed (${err.message}); sending it again with the same Idempotency-Key`,
    );
    await sleep(Math.min(err.retryAfter ?? 1, 30) * 1000);
    return api("POST", path, body, headers);
  }
}

/**
 * Wait until a job is completed, failed, cancelled or paused for confirmation.
 * `GET /jobs/{id}?wait=30` holds the request until the job settles. An API
 * that ignores `wait` answers at once, so a fast answer is followed by a
 * 3-second pause. A failed read (network error, 429, 5xx) is not a failed
 * job: the read is repeated.
 */
export async function waitForJob(id, { timeoutMs = 15 * 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new VargError(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for job ${id}. It may still be running: do not submit it again. Read it later with GET ${baseUrl()}/jobs/${id}`,
        { code: "wait_timeout", jobId: id },
      );
    }
    const started = Date.now();
    const wait = Math.max(1, Math.min(30, Math.ceil(left / 1000)));
    let job;
    try {
      job = await api("GET", `/jobs/${id}?wait=${wait}`);
    } catch (err) {
      if (!isTransient(err)) throw err; // 401, 403, 404: wrong key or job id
      log(
        `reading ${id} failed (${err.message}); the job is not affected, reading again`,
      );
    }
    if (job && SETTLED.has(job.status)) return job;
    if (job)
      log(
        `${id} ${job.status}${job.stage && job.stage !== job.status ? ` (${job.stage})` : ""}`,
      );
    if (Date.now() - started < 2000) {
      await sleep(Math.max(0, Math.min(3000, deadline - Date.now())));
    }
  }
}

/** Create a job, wait for it, and return it completed. Throws VargError otherwise. */
export async function run(path, body, options = {}) {
  const created = await createJob(path, body, options);
  const seconds = Math.round((created.estimated_duration_ms ?? 0) / 1000);
  log(
    `POST ${path} -> ${created.id} (${created.status}, about ${seconds}s, estimated ${created.estimated_cost_cents ?? "?"} credits)`,
  );
  const job = await waitForJob(created.id, options);
  if (job.status === "completed") return job;
  const why =
    job.status === "awaiting_confirmation"
      ? `approve it with POST /jobs/${job.id}/confirm`
      : (job.error ?? "no reason given");
  throw new VargError(`Job ${job.id} is ${job.status}: ${why}`, {
    code: `job_${job.status}`,
    jobId: job.id,
    details: { attempts: job.attempts },
  });
}

/** The URL of a completed job's first output file. */
export function outputUrl(job) {
  const url = job.output?.outputs?.[0]?.url;
  if (!url)
    throw new VargError(`Job ${job.id} (${job.status}) has no output`, {
      jobId: job.id,
    });
  return url;
}

/** What the given jobs cost in dollars. 1 credit = 1 cent; failed and cached jobs cost 0. */
export const costUsd = (...jobs) =>
  jobs.reduce((cents, job) => cents + (job.actual_cost_cents ?? 0), 0) / 100;

/** End an example on an error: one line on stderr, a non-zero exit code. */
export function fail(err) {
  console.error(`error: ${err?.message ?? err}`);
  process.exitCode = 1;
}
