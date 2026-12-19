import { setTimeout as delay } from "node:timers/promises";
import { BaseProvider } from "./base";
import type { JobStatusUpdate, ProviderConfig } from "../core/schema/types";

// https://pixelrouter.ai/docs — text prompts only. Never retry a generation POST.
type Kind = "image" | "video";
type Input = {
  type: Kind;
  model: string;
  prompt: string;
  aspect_ratio: string;
  duration?: number;
  resolution?: string;
};
type Row = Record<string, unknown>;
type Ticket = {
  id: string;
  type: Kind;
  model: string;
  limit: number;
  initial?: Row;
};

function amount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error("Invalid Pixel Router price or spending cap");
  return value;
}

class UncertainSubmission extends Error {}
// Pixel Router times out unresolved jobs after 90 minutes. Include a grace
// period for the server to settle the receipt before reclaiming capacity.
const reservationMs = 95 * 60_000;

function pixelRouter(
  key = process.env.PIXELROUTER_API_KEY?.trim() ?? "",
  signal?: AbortSignal,
) {
  if (!/^pr_(?:test_[a-f0-9]{48}|live_[a-f0-9]{64})$/.test(key))
    throw new Error("Set a Pixel Router API key");
  const sandbox = key.startsWith("pr_test_");
  const cap = amount(
    Number(process.env.PIXELROUTER_MAX_USD ?? (sandbox ? 0.25 : 0)),
  );
  if (!cap)
    throw new Error(
      "Set PIXELROUTER_MAX_USD to a positive per-output cap before live use",
    );
  const timeout = (ms: number) =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(ms)])
      : AbortSignal.timeout(ms);

  async function api(path: string, data?: Row, token?: string): Promise<Row> {
    const response = await fetch("https://pixelrouter.ai/v1/" + path, {
      method: data ? "POST" : "GET",
      redirect: "error",
      signal: timeout(30000),
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        ...(token && { "Idempotency-Key": token }),
      },
      body: data && JSON.stringify(data),
    });
    if (!response.ok) throw new Error("Pixel Router HTTP " + response.status);
    const result = (await response.json()) as Row;
    if (result.sandbox !== sandbox)
      throw new Error("Unexpected Pixel Router account mode");
    return result;
  }

  function verify(data: Row, type: Kind, model: string, limit: number) {
    if (
      data.type !== type ||
      typeof data.model !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(data.model) ||
      (model !== "auto" && model !== data.model) ||
      amount(data.cost_usd) > limit
    )
      throw new Error("Unexpected or over-budget Pixel Router response");
    return {
      model: data.model,
      limit: amount(data.cost_usd) || Math.min(limit, 0.000001),
    };
  }

  async function submit(input: Input): Promise<Ticket> {
    if (!input.prompt.trim()) throw new Error("A text prompt is required");
    const body = { ...input, max_cost: cap };
    if (sandbox) {
      delete body.duration;
      delete body.resolution;
    }
    for (let i = 0; i < (input.model === "auto" ? 2 : 1); i++) {
      const quote = verify(
        await api("quotes", body),
        input.type,
        body.model,
        body.max_cost,
      );
      body.model = quote.model;
      body.max_cost = quote.limit;
    }
    const requestId = crypto.randomUUID();
    try {
      const job = await api("generations", body, requestId);
      const id = job.id;
      if (
        typeof id !== "string" ||
        !/^(gen|live)_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
        id.startsWith("gen_") !== sandbox
      )
        throw new Error();
      return {
        id,
        model: body.model,
        type: body.type,
        limit: body.max_cost,
        initial: job,
      };
    } catch {
      throw new UncertainSubmission(
        "Submission uncertain. Check Pixel Router activity before retrying. Request " +
          requestId,
      );
    }
  }

  async function check(ticket: Ticket) {
    const job = ticket.initial ?? (await api("generations/" + ticket.id));
    delete ticket.initial;
    if (job.id !== ticket.id) throw new Error("Receipt changed");
    if (job.status === "pending" || job.status === "unknown") return null;
    if (job.status === "failed") return "failed" as const;
    if (job.status !== "completed")
      throw new Error("Unexpected receipt status");
    // A confirmed terminal receipt cannot improve on another poll. Keep
    // network errors and mismatched IDs retryable until the job is known.
    try {
      return completed(ticket, job);
    } catch {
      return "invalid" as const;
    }
  }

  function completed(ticket: Ticket, job: Row) {
    if (typeof job.output !== "string" || !job.output)
      throw new Error("Generation failed");
    verify(job, ticket.type, ticket.model, ticket.limit);
    const url = new URL(
      job.output,
      sandbox ? "https://pixelrouter.ai" : undefined,
    );
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      (sandbox &&
        (url.origin !== "https://pixelrouter.ai" ||
          !url.pathname.startsWith("/media/")))
    )
      throw new Error("Invalid output URL");
    return {
      url: url.href,
      model: ticket.model,
      id: ticket.id,
      costUsd: sandbox ? 0 : amount(job.cost_usd),
    };
  }

  async function generate(input: Input) {
    const ticket = await submit(input);

    try {
      while (!signal?.aborted) {
        signal?.throwIfAborted();
        const result = await check(ticket);
        if (result === "invalid")
          throw new TerminalFailure(
            "Rejected output for Pixel Router job " +
              ticket.id +
              ". Check activity before retrying.",
          );
        if (result === "failed")
          throw new TerminalFailure(
            "Pixel Router job " + ticket.id + " failed",
          );
        if (result) return result;
        await delay(2000, undefined, { signal });
      }
    } catch (error) {
      if (error instanceof TerminalFailure) throw error;
      /* Report only the receipt. Signed URLs and prompts must stay private. */
    }
    throw new Error(
      "Check Pixel Router job " + ticket.id + " before retrying.",
    );
  }
  return { submit, check, generate };
}

class TerminalFailure extends Error {}
type Checked = Awaited<ReturnType<ReturnType<typeof pixelRouter>["check"]>>;

/** Native queue adapter for Pixel Router. Instantiate once per API key. */
export class PixelRouterProvider extends BaseProvider {
  readonly name = "pixelrouter";
  private readonly directTimeout?: number;
  private submitting = 0;
  private readonly uncertainUntil: number[] = [];
  constructor(config: ProviderConfig = {}) {
    super(config);
    this.directTimeout = config.timeout;
  }
  private direct(type: Kind) {
    const ms = this.directTimeout ?? (type === "image" ? 300000 : 1800000);
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2147483647)
      throw new Error("Invalid Pixel Router timeout");
    return pixelRouter(this.config.apiKey, AbortSignal.timeout(ms));
  }
  // The executor reads status.output directly. Keep recent terminal
  // statuses separately so only outstanding work reserves a queue slot.
  private readonly terminal = new Map<string, JobStatusUpdate>();
  private readonly jobs = new Map<
    string,
    {
      ticket: Ticket;
      expires: number;
      api: ReturnType<typeof pixelRouter>;
      poll?: Promise<JobStatusUpdate>;
    }
  >();

  async submit(
    model: string,
    inputs: Record<string, unknown>,
    config?: ProviderConfig,
  ) {
    if (
      (inputs.type !== "image" && inputs.type !== "video") ||
      typeof inputs.prompt !== "string"
    )
      throw new Error("Provide type and prompt");
    if (
      Object.keys(inputs).some(
        (name) => !["prompt", "type", "aspect_ratio"].includes(name),
      )
    )
      throw new Error("Only text and aspect_ratio are supported");
    // Reserve capacity before awaiting any quote or paid submission.
    const now = Date.now();
    while (this.uncertainUntil.length && this.uncertainUntil[0]! <= now)
      this.uncertainUntil.shift();
    // An expired reservation no longer consumes capacity, but its receipt
    // may have completed. Keep the last 256 idle tickets for late collection.
    let reserved = this.submitting + this.uncertainUntil.length;
    const expired: string[] = [];
    for (const [id, entry] of this.jobs) {
      if (entry.poll || entry.expires > now) reserved++;
      else expired.push(id);
    }
    for (const id of expired.slice(0, -256)) this.jobs.delete(id);
    if (reserved >= 256)
      throw new Error(
        "Collect a Pixel Router result or wait for unresolved jobs to expire",
      );
    this.submitting++;
    try {
      const api = pixelRouter(config?.apiKey ?? this.config.apiKey);
      const ticket = await api.submit({
        model,
        type: inputs.type,
        prompt: inputs.prompt,
        aspect_ratio: String(inputs.aspect_ratio ?? "16:9"),
      });
      this.jobs.set(ticket.id, {
        api,
        ticket,
        expires: Date.now() + reservationMs,
      });
      return ticket.id;
    } catch (error) {
      if (error instanceof UncertainSubmission)
        this.uncertainUntil.push(Date.now() + reservationMs);
      throw error;
    } finally {
      this.submitting--;
    }
  }

  private finish(jobId: string, result: Checked): JobStatusUpdate {
    if (!result) return { status: "processing" };
    const status: JobStatusUpdate =
      result === "invalid"
        ? {
            status: "failed",
            error:
              "Rejected output for Pixel Router job " +
              jobId +
              ". Check activity before retrying.",
          }
        : result === "failed"
          ? { status: "failed", error: "Pixel Router generation failed" }
          : { status: "completed", output: result };
    return this.remember(jobId, status);
  }

  private remember(jobId: string, status: JobStatusUpdate): JobStatusUpdate {
    this.jobs.delete(jobId);
    if (this.terminal.size >= 256) {
      const oldest = this.terminal.keys().next().value;
      if (oldest !== undefined) this.terminal.delete(oldest);
    }
    this.terminal.set(jobId, status);
    return status;
  }

  async getStatus(jobId: string): Promise<JobStatusUpdate> {
    const finished = this.terminal.get(jobId);
    if (finished) return finished;
    const entry = this.jobs.get(jobId);
    if (!entry) throw new Error("Unknown Pixel Router job");
    entry.poll ??= entry.api
      .check(entry.ticket)
      .then((result) => this.finish(jobId, result))
      .catch((): JobStatusUpdate => {
        // JobRunner stops polling on exceptions. Only the receipt GET can be retried.
        const error = "Check Pixel Router job " + jobId + " before retrying.";
        if (Date.now() >= entry.expires) {
          return this.remember(jobId, { status: "failed", error });
        }
        return { status: "processing", error };
      })
      .finally(() => {
        entry.poll = undefined;
      });
    return entry.poll;
  }

  async getResult(jobId: string) {
    const result = await this.getStatus(jobId);
    if (result.status === "processing")
      throw new Error(result.error ?? "Pixel Router job is still processing");
    if (this.terminal.get(jobId) !== result || !this.terminal.delete(jobId))
      throw new Error("Pixel Router result already collected or expired");
    if (result.status === "failed") {
      throw new TerminalFailure(
        result.error ?? "Pixel Router job " + jobId + " failed",
      );
    }
    if (!result.output) throw new Error("Pixel Router job is still processing");
    return result.output;
  }

  generateImage(
    prompt: string,
    model = "auto",
    aspectRatio: "1:1" | "16:9" | "9:16" = "1:1",
  ) {
    return this.direct("image").generate({
      type: "image",
      model,
      prompt,
      aspect_ratio: aspectRatio,
    });
  }

  textToVideo(
    prompt: string,
    model = "auto",
    aspectRatio: "16:9" | "9:16" = "16:9",
  ) {
    return this.direct("video").generate({
      type: "video",
      model,
      prompt,
      aspect_ratio: aspectRatio,
    });
  }
}
