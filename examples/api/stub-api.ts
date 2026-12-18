/**
 * An offline stand-in for the varg API, used by examples.test.ts.
 *
 * It implements the part of https://api.varg.ai/v2 the examples call, strictly
 * enough that a wrong request fails the way the real API fails it: Bearer
 * auth, per-tool body validation, the four ffmpeg models, Idempotency-Key
 * replay, `GET /jobs/{id}?wait=`, `POST /jobs/{id}/retry`, `POST /estimate`
 * and `GET /billing/balance`. Nothing leaves 127.0.0.1 and nothing is charged.
 *
 * Every request and every job is written to a journal the tests assert on.
 */
import { randomUUID } from "node:crypto";

type Json = Record<string, unknown>;

export interface StubOptions {
  /** false = an API that ignores `?wait=` and answers every read at once. */
  honourWait?: boolean;
  /** Longest a read is held, in ms, whatever `?wait=` asks for. */
  maxWaitMs?: number;
  /** How long a job runs, in ms, by tool. */
  delays?: Partial<Record<Tool, number>>;
  /** reason_code of each failing attempt of the first video job, in order. */
  failFirstVideo?: string[];
  /** Credits the account can spend. A create that costs more answers 402. */
  balanceCents?: number;
  /** The first create starts its job, then the connection drops with no answer. */
  dropFirstCreate?: boolean;
  /** This many job reads answer 502 before reads work. */
  failJobReads?: number;
  /** This many creates answer 503, starting no job, before creates work. */
  failCreates?: number;
  /** This many output downloads answer 503 before downloads work. */
  failDownloads?: number;
  /** This many output downloads answer 200 and break off mid-body first. */
  breakDownloads?: number;
  /** Jobs stay `running` for ever. */
  neverFinish?: boolean;
  /**
   * Output URLs point at this stub (`GET /files/<name>`, no auth) and answer
   * with a small real file, for clients that download the result.
   */
  serveOutputs?: boolean;
}

type Tool = "image" | "video" | "music" | "ffmpeg";

export interface StubJob {
  id: string;
  tool: Tool;
  body: Json;
  idempotencyKey: string | null;
  priceCents: number;
  /** reason_code per attempt; undefined = that attempt succeeds. */
  plan: (string | undefined)[];
  attempt: number;
  startedAt: number;
  durationMs: number;
  outputUrl: string;
  /** Seconds of media in the output (video and music). */
  mediaSeconds: number | null;
}

export interface StubRequest {
  method: string;
  path: string;
  wait: string | null;
  idempotencyKey: string | null;
  body: Json | null;
  status: number;
  at: number;
}

export interface Stub {
  /** Use as VARG_BASE_URL. */
  url: string;
  options: StubOptions;
  requests: StubRequest[];
  jobs: StubJob[];
  /** Creates refused with 402: nothing started. */
  refused: { tool: Tool; body: Json }[];
  status(job: StubJob): string;
  /** Jobs that completed, i.e. were charged. */
  paidJobs(): StubJob[];
  chargedCents(): number;
  reads(jobId: string): StubRequest[];
  stop(): Promise<void>;
}

const MODELS: Record<Tool, string[]> = {
  image: ["nano_banana_3", "gpt_image_2_6", "flux_3_1_image"],
  video: ["grok_imagine_1_5_lite", "seedance_2_5", "wan_3"],
  music: ["eleven_music_v2_5", "mureka_9_5", "lyria_3_5"],
  ffmpeg: ["ffmpeg", "trim", "resize", "slice"],
};
const DEFAULT_DELAYS: Record<Tool, number> = {
  image: 300,
  video: 900,
  music: 300,
  ffmpeg: 300,
};
const REASONS: Record<string, string> = {
  provider_error: "the provider returned an error",
  content_policy: "the provider's content policy rejected the request",
  timeout: "the provider timed out",
};
const OUTPUT_HOST = "https://files.varg.test";
/** A 1x1 PNG: what `serveOutputs` answers for an image. */
export const STUB_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

class Refusal extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new Refusal(422, "invalid_input", message);

function publicUrl(value: unknown, field: string): string {
  if (typeof value !== "string") throw invalid(`${field}: expected string`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`${field}: Invalid URL`);
  }
  const local = /^(localhost|127\.|10\.|192\.168\.|\[)/.test(url.hostname);
  if (!/^https?:$/.test(url.protocol) || local) {
    throw invalid(`${field}: URL must be a public http(s) URL`);
  }
  return value;
}

function numberIn(value: unknown, field: string, min: number, max: number) {
  if (typeof value !== "number" || value < min || value > max) {
    throw invalid(`${field}: expected number between ${min} and ${max}`);
  }
  return value;
}

function prompt(body: Json) {
  if (typeof body.prompt !== "string" || body.prompt.length === 0) {
    throw invalid("prompt: expected string");
  }
}

/** Validate a create body the way the API does. Returns the price in credits. */
function validate(tool: Tool, body: Json): number {
  const model = body.model;
  if (typeof model !== "string" || model.length === 0) {
    throw new Refusal(422, "invalid_request", "'model' is required");
  }
  if (!MODELS[tool].includes(model)) {
    const close = MODELS[tool].filter((id) => model.includes(id));
    throw new Refusal(404, "model_not_found", `Unknown model: ${model}`, {
      ...(close.length > 0 && { did_you_mean: close.slice(-1) }),
      models_url: "/v2/models",
    });
  }
  if (tool === "image") {
    prompt(body);
    return 5;
  }
  if (tool === "video") {
    prompt(body);
    const seconds = numberIn(body.duration ?? 5, "duration", 1, 15);
    if (!Number.isInteger(seconds)) throw invalid("duration: expected integer");
    if (
      !["480p", "720p", "1080p"].includes((body.resolution ?? "720p") as string)
    ) {
      throw invalid("resolution: expected one of 480p, 720p, 1080p");
    }
    if (body.audio !== undefined && typeof body.audio !== "boolean") {
      throw invalid("audio: expected boolean");
    }
    const perSecond = model === "grok_imagine_1_5_lite" ? 3 : 42;
    return perSecond * seconds;
  }
  if (tool === "music") {
    prompt(body);
    return Math.ceil(0.25 * numberIn(body.duration ?? 30, "duration", 3, 600));
  }
  if (model === "trim") {
    publicUrl(body.url, "url");
    const start = numberIn(body.start, "start", 0, 86400);
    if (body.end !== undefined) numberIn(body.end, "end", 0, 86400);
    if (body.duration !== undefined)
      numberIn(body.duration, "duration", 0, 86400);
    if (typeof body.end === "number" && body.end <= start) {
      throw invalid("end: must be greater than start");
    }
  } else if (model === "resize") {
    publicUrl(body.url, "url");
    if (body.width === undefined && body.height === undefined) {
      throw invalid("width: width or height is required");
    }
  } else if (model === "slice") {
    publicUrl(body.video_url, "video_url");
  } else {
    if (typeof body.command !== "string")
      throw invalid("command: expected string");
    const inputs = body.input_files;
    const outputs = body.output_files;
    if (!inputs || typeof inputs !== "object")
      throw invalid("input_files: expected record");
    if (!outputs || typeof outputs !== "object")
      throw invalid("output_files: expected record");
    for (const [name, url] of Object.entries(inputs))
      publicUrl(url, `input_files.${name}`);
    const names = new Set([...Object.keys(inputs), ...Object.keys(outputs)]);
    for (const [, name] of body.command.matchAll(/\{\{(\w+)\}\}/g)) {
      if (!names.has(name as string)) {
        throw invalid(
          `command: {{${name}}} has no key in input_files or output_files`,
        );
      }
    }
  }
  return 5;
}

export function startStub(options: StubOptions = {}): Stub {
  const requests: StubRequest[] = [];
  const jobs: StubJob[] = [];
  const refused: { tool: Tool; body: Json }[] = [];
  const byKey = new Map<string, StubJob>();
  /** Answers that never reach the client: journalled with status 0. */
  const dropped = new WeakSet<Response>();
  let creates = 0;
  let failedReads = 0;
  let failedCreates = 0;
  let failedDownloads = 0;
  let brokenDownloads = 0;

  const status = (job: StubJob): string => {
    const elapsed = Date.now() - job.startedAt;
    if (options.neverFinish || elapsed < job.durationMs) {
      return elapsed < 50 ? "queued" : "running";
    }
    return job.plan[job.attempt] ? "failed" : "completed";
  };

  const view = (job: StubJob): Json => {
    const state = status(job);
    const live = state === "queued" || state === "running";
    const reason = job.plan[job.attempt];
    const attempts = job.plan.slice(0, job.attempt + 1).map((code, i) => {
      const failed = i < job.attempt || state === "failed";
      return {
        n: i + 1,
        provider: "stub",
        status: failed
          ? "failed"
          : state === "completed"
            ? "succeeded"
            : "running",
        ...(failed &&
          code && { reason: REASONS[code] ?? code, reason_code: code }),
      };
    });
    const actual =
      state === "completed" ? job.priceCents : state === "failed" ? 0 : null;
    return {
      id: job.id,
      status: state,
      stage: live ? (state === "queued" ? "queued" : "rendering") : null,
      attempts,
      tool_key: job.tool,
      input: job.body,
      output:
        state === "completed"
          ? {
              version: "v1",
              outputs: [
                {
                  url: job.outputUrl,
                  file_id: `file_${job.id.slice(4)}`,
                  media_type: job.outputUrl.endsWith(".png")
                    ? "image/png"
                    : job.outputUrl.endsWith(".mp3")
                      ? "audio/mpeg"
                      : "video/mp4",
                  size_bytes: 123456,
                },
              ],
            }
          : null,
      error:
        state === "failed"
          ? `Generation failed: ${REASONS[reason ?? ""] ?? reason}`
          : null,
      progress: live ? 0.5 : null,
      estimated_duration_ms: job.durationMs,
      estimated_cost_cents: job.priceCents,
      actual_cost_cents: actual,
      estimated_cost_usd: job.priceCents / 100,
      actual_cost_usd: actual === null ? null : actual / 100,
      urls: {
        self: `/v2/jobs/${job.id}`,
        status: `/v2/jobs/${job.id}/status`,
        cancel: `/v2/jobs/${job.id}/cancel`,
        retry: `/v2/jobs/${job.id}/retry`,
      },
      created_at: new Date(job.startedAt).toISOString(),
      completed_at: live
        ? null
        : new Date(job.startedAt + job.durationMs).toISOString(),
    };
  };

  const available = () =>
    (options.balanceCents ?? 10_000) -
    jobs.reduce(
      (sum, job) => sum + (status(job) === "completed" ? job.priceCents : 0),
      0,
    );

  function create(tool: Tool, body: Json, key: string | null): Response {
    if (failedCreates < (options.failCreates ?? 0)) {
      failedCreates += 1;
      return new Response("<html><h1>503 Service Unavailable</h1></html>", {
        status: 503,
      });
    }
    creates += 1;
    const replay = key ? byKey.get(key) : undefined;
    if (replay) return Response.json(view(replay), { status: 200 });

    const priceCents = validate(tool, body);
    if (priceCents > available()) {
      refused.push({ tool, body });
      const short = priceCents - available();
      throw new Refusal(
        402,
        "insufficient_balance",
        `This job needs ${priceCents} credits and ${available()} are available.`,
        {
          needed_cents: priceCents,
          available_cents: available(),
          shortfall_cents: short,
          top_up_url: `https://varg.ai/dashboard?topup=1&amount=${short}&team=personal`,
          alternatives: [],
        },
      );
    }

    const id = `job_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const extension =
      tool === "image"
        ? "png"
        : tool === "music"
          ? "mp3"
          : body.model === "ffmpeg"
            ? (Object.values(body.output_files as Json)[0] as string)
                .split(".")
                .pop()
            : "mp4";
    // A cut that starts at or after the end of a clip made here has no frames:
    // the job fails, as it does on the real API ({ start: 5 } on a 5 s clip).
    const source = jobs.find((j) => j.outputUrl === body.url);
    const emptyCut =
      body.model === "trim" &&
      typeof source?.mediaSeconds === "number" &&
      (body.start as number) >= source.mediaSeconds;
    const firstVideo =
      tool === "video" && !jobs.some((j) => j.tool === "video");
    const job: StubJob = {
      id,
      tool,
      body,
      idempotencyKey: key,
      priceCents,
      plan: emptyCut
        ? ["provider_error"]
        : firstVideo
          ? [...(options.failFirstVideo ?? []), undefined]
          : [undefined],
      attempt: 0,
      startedAt: Date.now(),
      durationMs: options.delays?.[tool] ?? DEFAULT_DELAYS[tool],
      outputUrl: options.serveOutputs
        ? `http://127.0.0.1:${server.port}/files/${id}.${extension}`
        : `${OUTPUT_HOST}/${id}.${extension}`,
      mediaSeconds:
        tool === "video" || tool === "music"
          ? ((body.duration as number) ?? null)
          : null,
    };
    jobs.push(job);
    if (key) byKey.set(key, job);

    if (options.dropFirstCreate && creates === 1) {
      // The job exists, the answer never arrives: the client sees ECONNRESET.
      const lost = new Response(
        new ReadableStream({ start: (c) => c.error() }),
      );
      dropped.add(lost);
      return lost;
    }
    return Response.json(view(job), { status: 202 });
  }

  async function read(job: StubJob, wait: string | null): Promise<Response> {
    if (failedReads < (options.failJobReads ?? 0)) {
      failedReads += 1;
      return new Response("<html><h1>502 Bad Gateway</h1></html>", {
        status: 502,
      });
    }
    const seconds = options.honourWait === false ? 0 : Number(wait ?? 0) || 0;
    const until =
      Date.now() + Math.min(seconds * 1000, options.maxWaitMs ?? 5000);
    while (Date.now() < until && ["queued", "running"].includes(status(job))) {
      await Bun.sleep(25);
    }
    return Response.json(view(job));
  }

  function estimate(body: Json): Response {
    const price = (item: Json, params: Json) => {
      const tool = (item.tool ?? item.capability) as Tool;
      if (!MODELS[tool])
        throw new Refusal(404, "tool_not_found", `Unknown tool: ${tool}`);
      return {
        tool,
        credits: validate(tool, { ...params, model: item.model }),
      };
    };
    if (Array.isArray(body.items)) {
      const items = (body.items as Json[]).map((item) => {
        try {
          const { tool, credits } = price(item, (item.params as Json) ?? {});
          return {
            capability: tool,
            model: item.model,
            credits,
            usd: credits / 100,
          };
        } catch (err) {
          if (!(err instanceof Refusal)) throw err;
          return {
            capability: item.tool ?? item.capability ?? "",
            model: item.model ?? "",
            credits: 0,
            usd: 0,
            valid: false,
            code: err.code,
            message: err.message,
          };
        }
      });
      const total = items.reduce((sum, item) => sum + item.credits, 0);
      return Response.json({
        items,
        total_credits: total,
        total_usd: total / 100,
      });
    }
    try {
      const { tool, credits } = price(body, body);
      return Response.json({
        valid: true,
        model: body.model,
        tool,
        pricing: { user_price_cents: credits, user_price_usd: credits / 100 },
      });
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      // POST /estimate answers a flat body, not the error envelope.
      return Response.json(
        { valid: false, code: err.code, message: err.message },
        { status: err.status },
      );
    }
  }

  async function route(req: Request, entry: StubRequest): Promise<Response> {
    const path = entry.path;
    if (!/^Bearer \S+/.test(req.headers.get("authorization") ?? "")) {
      throw new Refusal(401, "unauthorized", "Missing or invalid API key");
    }
    let body: Json = {};
    if (req.method === "POST") {
      const text = await req.text();
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        throw new Refusal(400, "invalid_request", "Body is not valid JSON");
      }
      entry.body = body;
    }

    const tool = path.match(/^\/v2\/(image|video|music|ffmpeg)$/)?.[1] as
      | Tool
      | undefined;
    if (tool && req.method === "POST")
      return create(tool, body, entry.idempotencyKey);
    if (path === "/v2/estimate" && req.method === "POST") return estimate(body);
    if (path === "/v2/billing/balance" && req.method === "GET") {
      return Response.json({
        available: available(),
        total_balance: available(),
        reserved: 0,
      });
    }

    const [, id, action] =
      path.match(/^\/v2\/jobs\/([^/]+)(?:\/(retry))?$/) ?? [];
    const job = jobs.find((j) => j.id === id);
    if (id && !job) throw new Refusal(404, "job_not_found", "Unknown job");
    if (job && !action && req.method === "GET") return read(job, entry.wait);
    if (job && action === "retry" && req.method === "POST") {
      if (status(job) !== "failed") {
        throw new Refusal(
          409,
          "invalid_state",
          `Job is ${status(job)}: only a failed or cancelled job can be retried`,
        );
      }
      job.attempt += 1;
      job.startedAt = Date.now();
      return Response.json(view(job));
    }
    throw new Refusal(404, "not_found", `No route: ${req.method} ${path}`);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      if (options.serveOutputs && url.pathname.startsWith("/files/")) {
        if (failedDownloads < (options.failDownloads ?? 0)) {
          failedDownloads += 1;
          return new Response("503", { status: 503 });
        }
        if (brokenDownloads < (options.breakDownloads ?? 0)) {
          brokenDownloads += 1;
          // Headers say 200, then the body errors before it is complete.
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(8));
                controller.error(new Error("connection lost"));
              },
            }),
            { headers: { "content-type": "image/png" } },
          );
        }
        const png = url.pathname.endsWith(".png");
        return new Response(png ? STUB_PNG : new Uint8Array(64), {
          headers: {
            "content-type": png ? "image/png" : "application/octet-stream",
          },
        });
      }
      const entry: StubRequest = {
        method: req.method,
        path: url.pathname,
        wait: url.searchParams.get("wait"),
        idempotencyKey: req.headers.get("idempotency-key"),
        body: null,
        status: 0,
        at: Date.now(),
      };
      requests.push(entry);
      let res: Response;
      try {
        res = await route(req, entry);
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        const { code, message, details } = err;
        res = Response.json(
          {
            error: { code, message, ...(details !== undefined && { details }) },
          },
          { status: err.status },
        );
      }
      entry.status = dropped.has(res) ? 0 : res.status;
      return res;
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/v2`,
    options,
    requests,
    jobs,
    refused,
    status,
    paidJobs: () => jobs.filter((job) => status(job) === "completed"),
    chargedCents: () => (options.balanceCents ?? 10_000) - available(),
    reads: (jobId) =>
      requests.filter(
        (r) => r.method === "GET" && r.path === `/v2/jobs/${jobId}`,
      ),
    stop: () => server.stop(true),
  };
}
