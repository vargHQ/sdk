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
    try {
      const job = await api("generations", body, crypto.randomUUID());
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
      throw new Error(
        "Submission uncertain. Check Pixel Router activity before retrying.",
      );
    }
  }

  async function check(ticket: Ticket) {
    const job = ticket.initial ?? (await api("generations/" + ticket.id));
    delete ticket.initial;
    if (job.id !== ticket.id) throw new Error("Receipt changed");
    if (job.status === "pending" || job.status === "unknown") return null;
    if (
      job.status !== "completed" ||
      typeof job.output !== "string" ||
      !job.output
    )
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
    const deadline = Date.now() + (input.type === "image" ? 300000 : 1800000);
    try {
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        const result = await check(ticket);
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch {
      /* Report only the receipt. Signed URLs and prompts must stay private. */
    }
    throw new Error(
      "Check Pixel Router job " + ticket.id + " before retrying.",
    );
  }
  return { submit, check, generate };
}

/** Native queue adapter for Pixel Router. Instantiate once per API key. */
export class PixelRouterProvider extends BaseProvider {
  readonly name = "pixelrouter";
  private readonly jobs = new Map<
    string,
    { ticket: Ticket; api: ReturnType<typeof pixelRouter>; result?: unknown }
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
    const api = pixelRouter(config?.apiKey ?? this.config.apiKey);
    const ticket = await api.submit({
      model,
      type: inputs.type,
      prompt: inputs.prompt,
      aspect_ratio: String(inputs.aspect_ratio ?? "16:9"),
    });
    // Keep only a bounded set of pending or recently completed queue entries.
    if (this.jobs.size >= 256) {
      const oldest = this.jobs.keys().next().value;
      if (oldest !== undefined) this.jobs.delete(oldest);
    }
    this.jobs.set(ticket.id, { api, ticket });
    return ticket.id;
  }

  async getStatus(jobId: string): Promise<JobStatusUpdate> {
    const entry = this.jobs.get(jobId);
    if (!entry) throw new Error("Unknown Pixel Router job");
    try {
      entry.result ??= await entry.api.check(entry.ticket);
      return entry.result
        ? { status: "completed", output: entry.result }
        : { status: "processing" };
    } catch {
      throw new Error("Check Pixel Router job " + jobId + " before retrying.");
    }
  }

  async getResult(jobId: string) {
    const result = await this.getStatus(jobId);
    if (!result.output) throw new Error("Pixel Router job is still processing");
    this.jobs.delete(jobId);
    return result.output;
  }

  generateImage(
    prompt: string,
    model = "auto",
    aspectRatio: "1:1" | "16:9" | "9:16" = "1:1",
  ) {
    return pixelRouter(this.config.apiKey).generate({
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
    return pixelRouter(this.config.apiKey).generate({
      type: "video",
      model,
      prompt,
      aspect_ratio: aspectRatio,
    });
  }
}
