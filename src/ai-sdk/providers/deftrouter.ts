import { NoSuchModelError, type ProviderV3 } from "@ai-sdk/provider";
import type { VideoModelV3, VideoModelV3CallOptions } from "../video-model";

export interface DeftrouterSettings {
  apiKey?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  onTask?: (taskId: string) => void | Promise<void>;
}

export interface DeftrouterProvider extends ProviderV3 {
  videoModel(modelId: string): VideoModelV3;
  resume(taskId: string, signal?: AbortSignal): Promise<Uint8Array>;
}

const base = "https://api.deftrouter.com/v1/videos";

function wait(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 3000);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function taskId(id: unknown): string {
  if (typeof id !== "string" || !/^task_[A-Za-z0-9]{32}$/.test(id)) {
    throw new Error("Invalid Deftrouter task ID");
  }
  return id;
}

function payload(model: string, o: VideoModelV3CallOptions) {
  if (
    o.n !== 1 ||
    o.fps != null ||
    o.files?.length ||
    o.resolution ||
    Object.keys(o.headers ?? {}).length
  ) {
    throw new Error(
      "Use one clip, native size tiers and pre-uploaded references in providerOptions.deftrouter. Custom headers and fps are unsupported.",
    );
  }
  const { maxQuoteUsd, idempotencyKey, ...options } =
    o.providerOptions.deftrouter ?? {};
  if (
    typeof maxQuoteUsd !== "number" ||
    !Number.isFinite(maxQuoteUsd) ||
    maxQuoteUsd < 0 ||
    typeof idempotencyKey !== "string" ||
    !/^[!-~]{1,191}$/.test(idempotencyKey)
  ) {
    throw new Error(
      "Provide maxQuoteUsd and a unique idempotencyKey for this clip",
    );
  }
  for (const field of ["model", "prompt", "duration", "aspect_ratio", "seed"]) {
    if (Object.hasOwn(options, field))
      throw new Error(`Use the SDK argument for ${field}`);
  }
  const body = JSON.stringify({
    ...options,
    model,
    prompt: o.prompt,
    duration: o.duration,
    aspect_ratio: o.aspectRatio,
    seed: o.seed,
  });
  return { maxQuoteUsd, idempotencyKey, body };
}

export function createDeftrouter(
  settings: DeftrouterSettings = {},
): DeftrouterProvider {
  async function request(
    path: string,
    signal: AbortSignal,
    body?: string,
    key?: string,
  ) {
    signal.throwIfAborted();
    const apiKey = settings.apiKey ?? process.env.DEFTROUTER_API_KEY;
    if (!apiKey) throw new Error("DEFTROUTER_API_KEY is required");
    const response = await (settings.fetch ?? fetch)(base + path, {
      method: body ? "POST" : "GET",
      body,
      signal,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body && { "Content-Type": "application/json" }),
        ...(key && { "Idempotency-Key": key }),
      },
    });
    if (!response.ok)
      throw new Error(`Deftrouter request failed (HTTP ${response.status})`);
    return response;
  }

  async function saveTask(id: string, signal: AbortSignal) {
    if (!settings.onTask) return;
    // Hand over the accepted ID even if cancellation raced the response.
    const saved = Promise.resolve(settings.onTask(id));
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      saved
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }

  async function resume(id: string, abort?: AbortSignal) {
    const path = `/${taskId(id)}`;
    const signal = AbortSignal.any([
      AbortSignal.timeout(30 * 60_000),
      ...(abort ? [abort] : []),
    ]);
    for (;;) {
      const { status } = await (await request(path, signal)).json();
      if (status === "completed") break;
      if (status !== "queued" && status !== "in_progress")
        throw new Error("Deftrouter task did not complete");
      await wait(signal);
    }
    const video = await request(`${path}/content`, signal);
    if (
      video.headers.get("content-type")?.split(";")[0]?.trim() !== "video/mp4"
    ) {
      throw new Error("Expected a Deftrouter MP4");
    }
    const bytes = new Uint8Array(await video.arrayBuffer());
    if (!bytes.length) throw new Error("Empty Deftrouter video");
    return bytes;
  }

  return {
    specificationVersion: "v3",
    resume,
    imageModel(modelId) {
      throw new NoSuchModelError({ modelId, modelType: "imageModel" });
    },
    embeddingModel(modelId) {
      throw new NoSuchModelError({ modelId, modelType: "embeddingModel" });
    },
    languageModel(modelId) {
      throw new NoSuchModelError({ modelId, modelType: "languageModel" });
    },
    videoModel(modelId) {
      return {
        specificationVersion: "v3",
        provider: "deftrouter",
        modelId,
        maxVideosPerCall: 1,
        async doGenerate(options) {
          const { maxQuoteUsd, body, idempotencyKey } = payload(
            modelId,
            options,
          );
          const timeout = AbortSignal.timeout(60_000);
          const signal = options.abortSignal
            ? AbortSignal.any([timeout, options.abortSignal])
            : timeout;
          const quote = await (await request("/quote", signal, body)).json();
          if (
            quote?.model !== modelId ||
            !Number.isFinite(quote.usd) ||
            quote.usd <= 0
          ) {
            throw new Error("Invalid Deftrouter quote");
          }
          if (quote.usd > maxQuoteUsd)
            throw new Error(
              `Quote of USD ${quote.usd} exceeds USD ${maxQuoteUsd}`,
            );
          // Submit the very same bytes once. A timeout may still mean the job was accepted.
          let id: string;
          try {
            const job = await (
              await request("", signal, body, idempotencyKey)
            ).json();
            id = taskId(job?.id);
          } catch (cause) {
            throw new Error(
              "No confirmed task ID. Check Task Logs before retrying. Keep the same key and payload.",
              { cause },
            );
          }
          try {
            await saveTask(id, signal);
            const video = await resume(id, options.abortSignal);
            return {
              videos: [video],
              warnings: [],
              providerMetadata: {
                deftrouter: { videos: [{ id, quotedUsd: quote.usd }] },
              },
              response: { timestamp: new Date(), modelId, headers: undefined },
            };
          } catch (cause) {
            throw new Error(
              `Check task ${id} before resuming. No new job was requested.`,
              { cause },
            );
          }
        },
      };
    },
  };
}

// Reads credentials only at request time, never when importing the SDK.
export const deftrouter = createDeftrouter();
