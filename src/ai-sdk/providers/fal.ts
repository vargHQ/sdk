import {
  type EmbeddingModelV3,
  type ImageModelV3,
  type ImageModelV3CallOptions,
  type ImageModelV3File,
  type LanguageModelV3,
  NoSuchModelError,
  type ProviderV3,
  type SharedV3Warning,
  type TranscriptionModelV3,
  type TranscriptionModelV3CallOptions,
} from "@ai-sdk/provider";
import { fal } from "@fal-ai/client";
import pMap from "p-map";
import { hashHex } from "../../runtime";
import type { CacheStorage } from "../cache";
import { fileCache } from "../file-cache";
import type { VideoModelV3, VideoModelV3CallOptions } from "../video-model";
import { normalizeProviderInput } from "./model-rules";

interface PendingRequest {
  request_id: string;
  endpoint: string;
  submitted_at: number;
}

const memoryStorage = new Map<string, { value: unknown; expires: number }>();

function createMemoryCache(): CacheStorage {
  return {
    async get(key: string) {
      const entry = memoryStorage.get(key);
      if (!entry) return undefined;
      if (entry.expires && Date.now() > entry.expires) {
        memoryStorage.delete(key);
        return undefined;
      }
      return entry.value;
    },
    async set(key: string, value: unknown, ttl?: number) {
      memoryStorage.set(key, { value, expires: ttl ? Date.now() + ttl : 0 });
    },
    async delete(key: string) {
      memoryStorage.delete(key);
    },
  };
}

// TODO: allow passing CacheStorage via providerOptions.fal.cacheStorage for proper serverless support
function createFalCache(name: string): CacheStorage {
  let cache: CacheStorage | null = null;
  let useFallback = false;
  const fallback = createMemoryCache();

  const getCache = () => {
    if (useFallback) return fallback;
    if (!cache) cache = fileCache({ dir: `.cache/${name}` });
    return cache;
  };

  return {
    async get(key) {
      if (useFallback) return fallback.get(key);
      try {
        return await getCache().get(key);
      } catch {
        useFallback = true;
        return fallback.get(key);
      }
    },
    async set(key, value, ttl) {
      if (useFallback) return fallback.set(key, value, ttl);
      try {
        await getCache().set(key, value, ttl);
      } catch {
        useFallback = true;
        await fallback.set(key, value, ttl);
      }
    },
    async delete(key) {
      if (useFallback) return fallback.delete(key);
      try {
        await getCache().delete(key);
      } catch {
        useFallback = true;
        await fallback.delete(key);
      }
    },
  };
}

const pendingStorage = createFalCache("fal-pending");

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const FAL_TIMEOUT_MS = (() => {
  if (!process.env.FAL_TIMEOUT_MS) return DEFAULT_TIMEOUT_MS;
  const parsed = Number.parseInt(process.env.FAL_TIMEOUT_MS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
})();

const VIDEO_MODELS: Record<string, { t2v: string; i2v: string }> = {
  // Kling O3 (v3) - latest with multi-prompt, voice IDs, 3-15s duration
  "kling-v3": {
    t2v: "fal-ai/kling-video/o3/pro/text-to-video",
    i2v: "fal-ai/kling-video/o3/pro/image-to-video",
  },
  "kling-v3-standard": {
    t2v: "fal-ai/kling-video/o3/standard/text-to-video",
    i2v: "fal-ai/kling-video/o3/standard/image-to-video",
  },
  // Kling O3 4K - native 4K output (i2v only, t2v falls back to pro)
  "kling-v3-4k-image-to-video": {
    t2v: "fal-ai/kling-video/o3/pro/text-to-video",
    i2v: "fal-ai/kling-video/o3/4k/image-to-video",
  },
  // Kling 4.0 — 720p/1080p, 3-30s, multi-shot, end frames
  "kling-v4": {
    t2v: "fal-ai/kling-video/v4/text-to-video",
    i2v: "fal-ai/kling-video/v4/image-to-video",
  },
  // Kling 4.0 Flash — 720p only, 3-20s, start frame only
  "kling-v4-flash": {
    t2v: "fal-ai/kling-video/v4/flash/text-to-video",
    i2v: "fal-ai/kling-video/v4/flash/image-to-video",
  },
  // Kling v2.6 - with native audio generation
  "kling-v2.6": {
    t2v: "fal-ai/kling-video/v2.6/pro/text-to-video",
    i2v: "fal-ai/kling-video/v2.6/pro/image-to-video",
  },
  "kling-v2.5": {
    t2v: "fal-ai/kling-video/v2.5-turbo/pro/text-to-video",
    i2v: "fal-ai/kling-video/v2.5-turbo/pro/image-to-video",
  },
  "kling-v2.1": {
    t2v: "fal-ai/kling-video/v2.1/pro/text-to-video",
    i2v: "fal-ai/kling-video/v2.1/pro/image-to-video",
  },
  "kling-v2": {
    t2v: "fal-ai/kling-video/v2/master/text-to-video",
    i2v: "fal-ai/kling-video/v2/master/image-to-video",
  },
  "wan-2.5": {
    t2v: "fal-ai/wan-25/text-to-video",
    i2v: "fal-ai/wan-25/image-to-video",
  },
  "wan-2.5-preview": {
    t2v: "fal-ai/wan-25-preview/text-to-video",
    i2v: "fal-ai/wan-25-preview/image-to-video",
  },
  minimax: {
    t2v: "fal-ai/minimax-video/text-to-video",
    i2v: "fal-ai/minimax-video/image-to-video",
  },
  // LTX-2 19B Distilled - video with native audio generation
  "ltx-2-19b-distilled": {
    t2v: "fal-ai/ltx-2-19b/distilled/text-to-video",
    i2v: "fal-ai/ltx-2-19b/distilled/image-to-video",
  },
  // Grok Imagine Video - xAI's video generation with audio
  "grok-imagine": {
    t2v: "xai/grok-imagine-video/text-to-video",
    i2v: "xai/grok-imagine-video/image-to-video",
  },
  // Sora 2 - OpenAI's video model via fal (t2v + i2v, with audio)
  "sora-2": {
    t2v: "fal-ai/sora-2/text-to-video",
    i2v: "fal-ai/sora-2/image-to-video",
  },
  "sora-2-pro": {
    t2v: "fal-ai/sora-2/text-to-video/pro",
    i2v: "fal-ai/sora-2/image-to-video/pro",
  },
};

// Video edit models - video-to-video editing
const VIDEO_EDIT_MODELS: Record<string, string> = {
  "grok-imagine-edit": "xai/grok-imagine-video/edit-video",
  "sora-2-remix": "fal-ai/sora-2/video-to-video/remix",
  "kling-v4-video-edit": "fal-ai/kling-video/v4/video-to-video/edit",
};

// Reference-to-video models - images/elements + prompt → video with character consistency
const REFERENCE_VIDEO_MODELS: Record<string, string> = {
  "kling-v3-pro-reference-to-video":
    "fal-ai/kling-video/o3/pro/reference-to-video",
  "kling-v3-4k-reference-to-video":
    "fal-ai/kling-video/o3/4k/reference-to-video",
  "kling-v4-reference-to-video": "fal-ai/kling-video/v4/reference-to-video",
  "kling-v4-flash-reference-to-video":
    "fal-ai/kling-video/v4/flash/reference-to-video",
};

// Keyframes-to-video models - ordered keyframe images → video
const KEYFRAMES_VIDEO_MODELS: Record<string, string> = {
  "kling-v4-keyframes-to-video": "fal-ai/kling-video/v4/keyframes-to-video",
};

// Video-to-video reference models - reference video + prompt → new video preserving motion/camera
const V2V_REFERENCE_MODELS: Record<string, string> = {
  "kling-v3-standard-v2v-reference":
    "fal-ai/kling-video/o3/standard/video-to-video/reference",
};

// Motion control models - video-to-video with motion transfer
const MOTION_CONTROL_MODELS: Record<string, string> = {
  "kling-v3-pro-motion-control": "fal-ai/kling-video/v3/pro/motion-control",
  "kling-v3-standard-motion-control":
    "fal-ai/kling-video/v3/standard/motion-control",
  "kling-v2.6-motion": "fal-ai/kling-video/v2.6/pro/motion-control",
  "kling-v2.6-motion-standard":
    "fal-ai/kling-video/v2.6/standard/motion-control",
};

// lipsync models - video + audio input
const LIPSYNC_MODELS: Record<string, string> = {
  "sync-v2": "fal-ai/sync-lipsync",
  "sync-v2-pro": "fal-ai/sync-lipsync/v2",
  "sync-v3": "fal-ai/sync-lipsync/v3",
  lipsync: "fal-ai/sync-lipsync",
  "omnihuman-v1.5": "fal-ai/bytedance/omnihuman/v1.5",
  "veed-fabric-1.0": "veed/fabric-1.0",
  "ltx-2-a2v": "fal-ai/ltx-2-19b/audio-to-video",
};

// Video upscale models - video input, upscaled video output
const VIDEO_UPSCALE_MODELS: Record<string, string> = {
  "seedvr-video": "fal-ai/seedvr/upscale/video",
  "topaz-video": "fal-ai/topaz/upscale/video",
  "bytedance-upscaler": "fal-ai/bytedance-upscaler/upscale/video",
  "sima-video-upscaler": "simalabs/sima-video-upscaler-lite",
};

/**
 * Normalize a model alias: underscores → hyphens. The prod API uses
 * underscored canonical names (nano_banana_pro, flux_pro, mai_image_2_5),
 * while the SDK historically uses hyphenated aliases (nano-banana-pro,
 * flux-pro, mai-image-2.5). Normalizing once here lets every lookup table
 * (IMAGE_MODELS, IMAGE_SIZE_MODELS, SINGULAR_IMAGE_URL_MODELS, …) store
 * only the hyphenated form and still accept the prod canonical spelling.
 * `raw:` prefix and strings containing `/` (upstream fal endpoints) are
 * returned unchanged.
 */
export function normalizeModelId(modelId: string): string {
  if (modelId.startsWith("raw:")) return modelId;
  if (modelId.includes("/")) return modelId;
  return modelId.replace(/_/g, "-");
}

export const IMAGE_MODELS: Record<string, string> = {
  // ── Flux (fal-ai/flux/*) ────────────────────────────────────────────────
  "flux-pro": "fal-ai/flux-pro/v1.1",
  "flux-dev": "fal-ai/flux/dev",
  "flux-schnell": "fal-ai/flux/schnell",
  // ── Recraft ─────────────────────────────────────────────────────────────
  "recraft-v3": "fal-ai/recraft/v3/text-to-image",
  "recraft-v4-pro": "fal-ai/recraft/v4/pro/text-to-image",
  // ── Nano Banana 3 (Google, 2026-12-08): varg's default image model ──────
  // "nano-banana-3" auto-routes to /edit when files are passed.
  "nano-banana-3": "google/nano-banana-3",
  "nano-banana-3/edit": "google/nano-banana-3/edit",
  // ── Nano Banana (Google Gemini 3 Pro Image) ─────────────────────────────
  "nano-banana-pro": "fal-ai/nano-banana-pro",
  "nano-banana-pro/edit": "fal-ai/nano-banana-pro/edit",
  "nano-banana-2": "fal-ai/nano-banana-2",
  "nano-banana-2/edit": "fal-ai/nano-banana-2/edit",
  // ── Seedream ────────────────────────────────────────────────────────────
  "seedream-v4.5/edit": "fal-ai/bytedance/seedream/v4.5/edit",
  "seedream-5-pro": "bytedance/seedream/v5/pro/text-to-image",
  "seedream-5-pro/edit": "bytedance/seedream/v5/pro/edit",
  // ── Qwen Image 2 (standard + pro) ───────────────────────────────────────
  "qwen-image-2": "fal-ai/qwen-image-2/text-to-image",
  "qwen-image-2/edit": "fal-ai/qwen-image-2/edit",
  "qwen-image-2-pro": "fal-ai/qwen-image-2/pro/text-to-image",
  "qwen-image-2-pro/edit": "fal-ai/qwen-image-2/pro/edit",
  // ── Qwen Image Edit 2511 Multiple Angles ─────────────────────────────────
  "qwen-angles": "fal-ai/qwen-image-edit-2511-multiple-angles",
  // ── Grok Imagine Image (xAI) ─────────────────────────────────────────────
  "grok-imagine-image": "xai/grok-imagine-image",
  "grok-imagine-image/edit": "xai/grok-imagine-image/edit",
  // ── Krea 2 ──────────────────────────────────────────────────────────────
  "krea-2-turbo-style": "fal-ai/krea-2/turbo/style",
  // ── Reve ────────────────────────────────────────────────────────────────
  "reve/edit": "fal-ai/reve/edit",
  // ── Phota ───────────────────────────────────────────────────────────────
  phota: "fal-ai/phota",
  "phota/edit": "fal-ai/phota/edit",
  "phota/enhance": "fal-ai/phota/enhance",
  // ── Microsoft MAI-Image-2.5 (2026-07) ────────────────────────────────────
  "mai-image-2-5": "microsoft/mai-image-2.5",
  "mai-image-2-5/edit": "microsoft/mai-image-2.5/edit",
  // ── OpenAI GPT Image 2.5 (2026-09, fal-hosted) ───────────────────────────
  // Flare = fast/default; Sunburst = premium (reachable via exact addressing).
  "gpt-image-2-5": "openai/gpt-image-2.5/flare/text-to-image",
  "gpt-image-2-5/edit": "openai/gpt-image-2.5/flare/edit",
  "gpt-image-2-5-sunburst": "openai/gpt-image-2.5/sunburst/text-to-image",
  "gpt-image-2-5-sunburst/edit": "openai/gpt-image-2.5/sunburst/edit",
  // ── Ideogram 4.5 (2026-09) ──────────────────────────────────────────────
  // Typography-first t2i + edit. "ideogram-v4-5" auto-routes to /edit when
  // files are passed (see resolveImageEndpoint).
  "ideogram-v4-5": "ideogram/v4.5",
  "ideogram-v4-5/edit": "ideogram/v4.5/edit",
  // ── Image upscale models ────────────────────────────────────────────────
  seedvr: "fal-ai/seedvr/upscale/image",
  "recraft-clarity": "fal-ai/recraft-clarity-upscale",
  "clarity-upscaler": "fal-ai/clarity-upscaler",
  topaz: "fal-ai/topaz/upscale/image",
  ccsr: "fal-ai/ccsr",
  "aura-sr": "fal-ai/aura-sr",
};

// Ideogram 4.5 — fal schemas are additionalProperties:false, so unknown fields
// (e.g. `acceleration`, `aspect_ratio`, `image_urls`) are rejected with a 422.
// Edit takes ONE source `image_url` plus up to 4 `reference_image_urls`.
// Raw upstream ids are listed too: normalizeModelId leaves ids with "/" as-is.
const IDEOGRAM_IMAGE_MODELS_LIST = [
  "ideogram-v4-5",
  "ideogram-v4-5/edit",
  "ideogram/v4.5",
  "ideogram/v4.5/edit",
];
const IDEOGRAM_IMAGE_MODELS = new Set(IDEOGRAM_IMAGE_MODELS_LIST);
const IDEOGRAM_MAX_REFERENCES = 4;

// Models that use image_size instead of aspect_ratio
const IMAGE_SIZE_MODELS = new Set([
  "flux-schnell",
  "flux-dev",
  "flux-pro",
  "seedream-v4.5/edit",
  "seedream-5-pro",
  "seedream-5-pro/edit",
  "qwen-image-2",
  "qwen-image-2/edit",
  "qwen-image-2-pro",
  "qwen-image-2-pro/edit",
  "recraft-v4-pro",
  "gpt-image-2-5",
  "gpt-image-2-5/edit",
  "gpt-image-2-5-sunburst",
  "gpt-image-2-5-sunburst/edit",
  ...IDEOGRAM_IMAGE_MODELS_LIST,
]);

// Qwen Angles model - image-to-image with camera angle adjustment
const QWEN_ANGLES_MODELS = new Set(["qwen-angles"]);

// Models that use singular image_url instead of image_urls array
const SINGULAR_IMAGE_URL_MODELS = new Set([
  "reve/edit",
  "phota/enhance",
  // Image upscale models
  "seedvr",
  "recraft-clarity",
  "clarity-upscaler",
  "topaz",
  "ccsr",
  "aura-sr",
]);

/**
 * Put resolved file URLs on the fal input using the field layout the model
 * expects. Mutates `input`. `id` is the normalized model id.
 *   - singular models (reve/edit, upscalers): image_url = urls[0]
 *   - Ideogram 4.5: image_url = urls[0], reference_image_urls = urls[1..4]
 *   - everything else: image_urls = urls
 */
export function applyImageFileInputs(
  id: string,
  input: Record<string, unknown>,
  urls: string[],
): void {
  if (urls.length === 0) return;
  if (IDEOGRAM_IMAGE_MODELS.has(id)) {
    const refs = urls.slice(1);
    if (refs.length > IDEOGRAM_MAX_REFERENCES) {
      throw new Error(
        `ideogram-v4-5 accepts 1 source image + up to ${IDEOGRAM_MAX_REFERENCES} references (${urls.length} files given)`,
      );
    }
    input.image_url = urls[0];
    if (refs.length > 0) input.reference_image_urls = refs;
    return;
  }
  if (SINGULAR_IMAGE_URL_MODELS.has(id)) {
    input.image_url = urls[0];
    return;
  }
  input.image_urls = urls;
}

/** Whether the model accepts fal's `acceleration` field. */
export function supportsImageAcceleration(id: string): boolean {
  return !IDEOGRAM_IMAGE_MODELS.has(id);
}

/**
 * Resolve an image model id (SDK alias, prod canonical, raw fal id, or
 * "raw:"-prefixed) to the fal endpoint, routing dual-endpoint families to
 * their edit endpoint when files are present.
 */
export function resolveImageEndpoint(
  modelId: string,
  hasFiles?: boolean,
): string {
  const id = normalizeModelId(modelId);
  if (id.startsWith("raw:")) {
    return id.slice(4);
  }

  // Nano Banana 2: route to /edit when images are provided, base endpoint for t2i
  if (id === "nano-banana-2" && hasFiles) {
    return "fal-ai/nano-banana-2/edit";
  }

  // Nano Banana 3: the same split, on Google's fal endpoints
  if (id === "nano-banana-3" && hasFiles) {
    return "google/nano-banana-3/edit";
  }

  // Ideogram 4.5: t2i takes no images at all — files always mean /edit
  if ((id === "ideogram-v4-5" || id === "ideogram/v4.5") && hasFiles) {
    return "ideogram/v4.5/edit";
  }

  return IMAGE_MODELS[id] ?? id;
}

// Map aspect ratio to image_size for Qwen Angles (base dimension 1024)
const ASPECT_RATIO_TO_QWEN_SIZE: Record<
  string,
  { width: number; height: number }
> = {
  "1:1": { width: 1024, height: 1024 },
  "4:3": { width: 1024, height: 768 },
  "3:4": { width: 768, height: 1024 },
  "16:9": { width: 1024, height: 576 },
  "9:16": { width: 576, height: 1024 },
  "3:2": { width: 1024, height: 683 },
  "2:3": { width: 683, height: 1024 },
};

// Map aspect ratio strings to image_size enum values
const ASPECT_RATIO_TO_IMAGE_SIZE: Record<string, string> = {
  "1:1": "square",
  "4:3": "landscape_4_3",
  "3:4": "portrait_4_3",
  "16:9": "landscape_16_9",
  "9:16": "portrait_16_9",
};

const TRANSCRIPTION_MODELS: Record<string, string> = {
  whisper: "fal-ai/whisper",
  "whisper-large-v3": "fal-ai/whisper",
};

function getMediaType(file: ImageModelV3File): string | undefined {
  if (file.type === "file") return file.mediaType;
  const ext = file.url.split(".").pop()?.toLowerCase();
  const mimeTypes: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    mp4: "video/mp4",
  };
  return mimeTypes[ext ?? ""];
}

function detectImageType(bytes: Uint8Array): string | undefined {
  // Check magic bytes for common image formats
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  ) {
    return "image/webp";
  }
  return undefined;
}

const uploadCache = createFalCache("fal-uploads");

async function fileToUrl(file: ImageModelV3File): Promise<string> {
  if (file.type === "url") return file.url;
  const data = file.data;
  const bytes =
    typeof data === "string"
      ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
      : data;

  const hash = hashHex(bytes);
  const cached = (await uploadCache.get(hash)) as string | undefined;
  if (cached) return cached;

  const mediaType = file.mediaType ?? detectImageType(bytes) ?? "image/png";
  const url = await fal.storage.upload(
    new Blob([bytes as BlobPart], { type: mediaType }),
  );
  await uploadCache.set(hash, url, 7 * 24 * 60 * 60 * 1000);
  return url;
}

// Takes the bytes as a view: a Blob copies only the view's own range. Its
// backing buffer can be larger (a small Node Buffer sits in a shared pool),
// and those other bytes must not be uploaded.
async function uploadBuffer(bytes: Uint8Array): Promise<string> {
  return fal.storage.upload(new Blob([bytes as BlobPart]));
}

export function computePendingKey(
  endpoint: string,
  input: Record<string, unknown>,
  stableKey?: string,
): string {
  const keyData = stableKey ?? JSON.stringify({ endpoint, input });
  const hash = hashHex(keyData);
  return `pending_${hash}`;
}

export async function computeFileHashes(
  files: ImageModelV3File[] | undefined,
): Promise<string[]> {
  if (!files || files.length === 0) return [];
  return Promise.all(
    files.map(async (f) => {
      if (f.type === "url") return f.url;
      const bytes =
        typeof f.data === "string"
          ? Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))
          : f.data;
      return hashHex(bytes);
    }),
  );
}

async function executeWithQueueRecovery<T>(
  endpoint: string,
  input: Record<string, unknown>,
  options: {
    logs?: boolean;
    onQueueUpdate?: (status: { status: string }) => void;
    stableKey?: string;
  } = {},
): Promise<T> {
  const { logs = true, onQueueUpdate, stableKey } = options;
  const pendingKey = computePendingKey(endpoint, input, stableKey);

  const pending = (await pendingStorage.get(pendingKey)) as
    | PendingRequest
    | undefined;

  if (pending) {
    try {
      const status = await fal.queue.status(pending.endpoint, {
        requestId: pending.request_id,
        logs,
      });

      if (status.status === "COMPLETED") {
        console.log(
          `\x1b[32m⚡ recovered completed job from queue (${pending.request_id.slice(0, 8)}...)\x1b[0m`,
        );
        const result = await fal.queue.result(pending.endpoint, {
          requestId: pending.request_id,
        });
        await pendingStorage.delete(pendingKey);
        return result as T;
      }

      if (status.status === "IN_QUEUE" || status.status === "IN_PROGRESS") {
        console.log(
          `\x1b[33m⏳ resuming pending job (${pending.request_id.slice(0, 8)}...) - status: ${status.status}\x1b[0m`,
        );
        await fal.queue.subscribeToStatus(pending.endpoint, {
          requestId: pending.request_id,
          logs,
          timeout: FAL_TIMEOUT_MS,
          ...(onQueueUpdate != null ? { onQueueUpdate } : {}),
        });
        const result = await fal.queue.result(pending.endpoint, {
          requestId: pending.request_id,
        });
        await pendingStorage.delete(pendingKey);
        return result as T;
      }

      await pendingStorage.delete(pendingKey);
    } catch (error) {
      const isNotFound =
        error instanceof Error &&
        (error.message.includes("not found") ||
          error.message.includes("404") ||
          error.message.includes("does not exist"));

      if (isNotFound) {
        console.log(
          `\x1b[33m⚠ pending job expired or not found, submitting new request\x1b[0m`,
        );
        await pendingStorage.delete(pendingKey);
      } else {
        console.log(
          `\x1b[33m⚠ pending job check failed (${error instanceof Error ? error.message : "unknown"}), keeping for retry\x1b[0m`,
        );
        throw error;
      }
    }
  }

  const { request_id } = await fal.queue.submit(endpoint, { input });

  await pendingStorage.set(
    pendingKey,
    {
      request_id,
      endpoint,
      submitted_at: Date.now(),
    } satisfies PendingRequest,
    24 * 60 * 60 * 1000,
  );

  console.log(
    `\x1b[36m📋 queued job ${request_id.slice(0, 8)}... (recoverable on timeout)\x1b[0m`,
  );

  try {
    await fal.queue.subscribeToStatus(endpoint, {
      requestId: request_id,
      logs,
      timeout: FAL_TIMEOUT_MS,
      ...(onQueueUpdate != null ? { onQueueUpdate } : {}),
    });

    const result = await fal.queue.result(endpoint, {
      requestId: request_id,
    });

    await pendingStorage.delete(pendingKey);
    return result as T;
  } catch (error) {
    console.log(
      `\x1b[33m⚠ job ${request_id.slice(0, 8)}... saved for recovery on next run\x1b[0m`,
    );
    throw error;
  }
}

class FalVideoModel implements VideoModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "fal";
  readonly modelId: string;
  readonly maxVideosPerCall = 1;

  constructor(modelId: string) {
    this.modelId = modelId;
  }

  async doGenerate(options: VideoModelV3CallOptions) {
    const {
      prompt,
      duration,
      aspectRatio,
      files,
      providerOptions,
      abortSignal,
    } = options;
    const warnings: SharedV3Warning[] = [];

    const _hasVideoInput = files?.some((f) =>
      getMediaType(f)?.startsWith("video/"),
    );
    const hasImageInput = files?.some((f) =>
      getMediaType(f)?.startsWith("image/"),
    );
    const _hasAudioInput = files?.some((f) =>
      getMediaType(f)?.startsWith("audio/"),
    );

    const isLipsync = LIPSYNC_MODELS[this.modelId] !== undefined;
    const isMotionControl = MOTION_CONTROL_MODELS[this.modelId] !== undefined;
    const isVideoEdit = VIDEO_EDIT_MODELS[this.modelId] !== undefined;
    const isVideoUpscale = VIDEO_UPSCALE_MODELS[this.modelId] !== undefined;
    const isReferenceVideo = REFERENCE_VIDEO_MODELS[this.modelId] !== undefined;
    const isV2VReference = V2V_REFERENCE_MODELS[this.modelId] !== undefined;
    const isKeyframes = KEYFRAMES_VIDEO_MODELS[this.modelId] !== undefined;
    const isKlingV3 =
      this.modelId === "kling-v3" ||
      this.modelId === "kling-v3-standard" ||
      this.modelId === "kling-v3-4k-image-to-video";
    const isKlingV4 =
      this.modelId === "kling-v4" || this.modelId === "kling-v4-flash";
    const isKlingV26 = this.modelId === "kling-v2.6";
    const isLtx2 = this.modelId === "ltx-2-19b-distilled";
    const isGrokImagine = this.modelId === "grok-imagine";
    const isSora2 = this.modelId === "sora-2" || this.modelId === "sora-2-pro";

    const fileHashes = await computeFileHashes(files as ImageModelV3File[]);

    const endpoint = isLipsync
      ? this.resolveLipsyncEndpoint()
      : isMotionControl
        ? this.resolveMotionControlEndpoint()
        : isVideoEdit
          ? this.resolveVideoEditEndpoint()
          : isVideoUpscale
            ? this.resolveVideoUpscaleEndpoint()
            : isReferenceVideo
              ? this.resolveReferenceVideoEndpoint()
              : isV2VReference
                ? this.resolveV2VReferenceEndpoint()
                : isKeyframes
                  ? this.resolveKeyframesEndpoint()
                  : this.resolveEndpoint(hasImageInput ?? false);

    const input: Record<string, unknown> = {
      ...(providerOptions?.fal ?? {}),
    };

    if (isLipsync) {
      // Lipsync: either (video + audio) or (image + audio), depending on model
      const videoFile = files?.find((f) =>
        getMediaType(f)?.startsWith("video/"),
      );
      const imageFile = files?.find((f) =>
        getMediaType(f)?.startsWith("image/"),
      );
      const audioFile = files?.find((f) =>
        getMediaType(f)?.startsWith("audio/"),
      );

      if (videoFile) {
        input.video_url = await fileToUrl(videoFile);
      } else if (imageFile) {
        input.image_url = await fileToUrl(imageFile);
      }
      if (audioFile) {
        input.audio_url = await fileToUrl(audioFile);
      }

      // OmniHuman and LTX-2 a2v support prompt (required for LTX-2 a2v)
      if (
        prompt &&
        (this.modelId === "omnihuman-v1.5" ||
          this.modelId === "omnihuman-v2" ||
          this.modelId === "ltx-2-a2v")
      ) {
        input.prompt = prompt;
      }
    } else if (isMotionControl) {
      // Motion control: image + reference video input
      if (prompt) {
        input.prompt = prompt;
      }

      const imageFile = files?.find((f) =>
        getMediaType(f)?.startsWith("image/"),
      );
      const videoFile = files?.find((f) =>
        getMediaType(f)?.startsWith("video/"),
      );

      if (imageFile) {
        input.image_url = await fileToUrl(imageFile);
      }
      if (videoFile) {
        input.video_url = await fileToUrl(videoFile);
      }

      // Default character orientation to 'video' for better motion matching
      if (!input.character_orientation) {
        input.character_orientation = "video";
      }

      // Default to keeping original sound
      if (input.keep_original_sound === undefined) {
        input.keep_original_sound = true;
      }

      // Pass aspect ratio so the provider returns the correct output dimensions
      if (aspectRatio && !input.aspect_ratio) {
        input.aspect_ratio = aspectRatio;
      }
    } else if (isVideoEdit) {
      // Video edit: video input + prompt for editing instruction
      input.prompt = prompt;

      const videoFile = files?.find((f) =>
        getMediaType(f)?.startsWith("video/"),
      );

      if (videoFile) {
        input.video_url = await fileToUrl(videoFile);
      }

      // Kling v4 edit accepts reference images (image_urls) and elements
      if (isKlingV4 && files) {
        const imageFiles = files.filter((f) =>
          getMediaType(f)?.startsWith("image/"),
        );
        if (imageFiles.length > 0) {
          const imageUrls: string[] = [];
          for (const imgFile of imageFiles) {
            imageUrls.push(await fileToUrl(imgFile));
          }
          input.image_urls = imageUrls;
        }
        if (!input.resolution) {
          input.resolution = "1080p";
        }
      } else if (!input.resolution) {
        // Grok Imagine Edit supports resolution: "auto", "480p", "720p"
        input.resolution = "auto";
      }
    } else if (isVideoUpscale) {
      // Video upscale: video input, no prompt needed
      const videoFile = files?.find((f) =>
        getMediaType(f)?.startsWith("video/"),
      );

      if (videoFile) {
        input.video_url = await fileToUrl(videoFile);
      }
    } else if (isKeyframes) {
      // Keyframes-to-video: ordered keyframe images + prompt → video
      // Keyframes array (with time) and voice_ids passed via providerOptions.fal
      input.prompt = prompt;

      if (files) {
        const imageFiles = files.filter((f) =>
          getMediaType(f)?.startsWith("image/"),
        );
        if (imageFiles.length >= 2) {
          // Build keyframes from image files; time comes from
          // providerOptions.fal.keyframes (array of {time} objects) if provided,
          // otherwise fal spaces them evenly.
          const falOpts = (providerOptions?.fal ?? {}) as Record<
            string,
            unknown
          >;
          const timeOverrides = Array.isArray(falOpts.keyframes)
            ? (falOpts.keyframes as Array<{ time?: number }>)
            : [];
          const keyframes: Array<{ image_url: string; time?: number }> = [];
          for (let i = 0; i < imageFiles.length; i++) {
            const kf: { image_url: string; time?: number } = {
              image_url: await fileToUrl(imageFiles[i]!),
            };
            if (timeOverrides[i]?.time !== undefined) {
              kf.time = timeOverrides[i]!.time;
            }
            keyframes.push(kf);
          }
          input.keyframes = keyframes;
        }
      }

      // Duration normalization
      const normalized = normalizeProviderInput(this.modelId, { duration });
      input.duration = normalized.duration;

      if (!input.aspect_ratio) {
        input.aspect_ratio = aspectRatio ?? "16:9";
      }
    } else if (isReferenceVideo) {
      // Reference-to-video: prompt + optional start/end images + reference images
      // Elements and multi_prompt are passed via providerOptions.fal
      if (prompt) {
        input.prompt = prompt;
      }

      if (files) {
        const imageFiles = files.filter((f) =>
          getMediaType(f)?.startsWith("image/"),
        );
        // First image → start_image_url, second → end_image_url
        if (imageFiles[0]) {
          input.start_image_url = await fileToUrl(imageFiles[0]);
        }
        if (imageFiles[1]) {
          input.end_image_url = await fileToUrl(imageFiles[1]);
        }
        // Additional images (3+) → image_urls for style/appearance reference
        if (imageFiles.length > 2) {
          const additionalUrls: string[] = [];
          for (let i = 2; i < imageFiles.length; i++) {
            additionalUrls.push(await fileToUrl(imageFiles[i]!));
          }
          input.image_urls = additionalUrls;
        }
      }

      // Duration as string integer for Kling O3
      const normalized = normalizeProviderInput(this.modelId, { duration });
      input.duration = normalized.duration;

      if (!input.aspect_ratio) {
        input.aspect_ratio = aspectRatio ?? "16:9";
      }

      // Default to generating audio (Kling O3 reference; Kling v4 ref has no audio field)
      if (input.generate_audio === undefined && !isKlingV4) {
        input.generate_audio = true;
      }
    } else if (isV2VReference) {
      // Video-to-video reference: reference video + prompt → new video preserving motion/camera
      // Elements and image_urls are passed via providerOptions.fal
      if (prompt) {
        input.prompt = prompt;
      }

      const videoFile = files?.find((f) =>
        getMediaType(f)?.startsWith("video/"),
      );
      if (videoFile) {
        input.video_url = await fileToUrl(videoFile);
      }

      // Reference images from file inputs (for style/appearance)
      if (files) {
        const imageFiles = files.filter((f) =>
          getMediaType(f)?.startsWith("image/"),
        );
        if (imageFiles.length > 0) {
          const imageUrls: string[] = [];
          for (const imgFile of imageFiles) {
            imageUrls.push(await fileToUrl(imgFile));
          }
          input.image_urls = imageUrls;
        }
      }

      // Duration as string integer for Kling O3
      const normalized = normalizeProviderInput(this.modelId, { duration });
      input.duration = normalized.duration;

      if (!input.aspect_ratio) {
        input.aspect_ratio = aspectRatio ?? "auto";
      }

      // Default to keeping original audio from reference video
      if (input.keep_audio === undefined) {
        input.keep_audio = true;
      }
    } else {
      // Standard video generation
      input.prompt = prompt;

      // LTX-2 uses num_frames instead of duration, and has different defaults
      if (isLtx2) {
        // LTX-2: convert duration to num_frames (25fps default)
        // Always set num_frames from duration unless explicitly provided via providerOptions
        if (input.num_frames === undefined) {
          const fps = (input.fps as number) ?? 25;
          const durationSec = duration ?? 5; // default 5 seconds
          input.num_frames = Math.round(durationSec * fps);
        }
        // LTX-2 uses video_size instead of aspect_ratio
        if (input.video_size === undefined) {
          input.video_size = "auto";
        }
      } else {
        // Apply model-specific duration normalization via Zod schemas
        // (clamp to valid range, round floats, convert type e.g. number → string for Kling v3)
        const normalized = normalizeProviderInput(this.modelId, { duration });
        input.duration = normalized.duration;

        // Model-specific non-duration defaults
        if (isGrokImagine) {
          if (!input.resolution) {
            input.resolution = "720p";
          }
        } else if (isSora2) {
          if (input.delete_video === undefined) {
            input.delete_video = false;
          }
        }
      }

      if (hasImageInput && files) {
        const imageFiles = files.filter((f) =>
          getMediaType(f)?.startsWith("image/"),
        );
        const firstImage = imageFiles[0];
        if (firstImage) {
          // First image is start image
          input.image_url = await fileToUrl(firstImage);
          // Second image (if provided) is end image for Kling v2.6, v3, v4 and LTX-2
          const secondImage = imageFiles[1];
          if ((isKlingV3 || isKlingV4 || isKlingV26 || isLtx2) && secondImage) {
            input.end_image_url = await fileToUrl(secondImage);
          }
        }
      } else if (!isLtx2) {
        // LTX-2 uses video_size, not aspect_ratio
        input.aspect_ratio = aspectRatio ?? "16:9";
      }

      // Kling v2.6+, O3 (v3), and LTX-2 support native audio generation
      if (isKlingV3 || isKlingV26 || isLtx2) {
        // Default to generating audio unless explicitly disabled
        if (input.generate_audio === undefined) {
          input.generate_audio = true;
        }
      }

      // LTX-2 specific defaults
      if (isLtx2) {
        // Enable multiscale for better coherence (default: true)
        if (input.use_multiscale === undefined) {
          input.use_multiscale = true;
        }
        // Enable prompt expansion for better results (default: true)
        if (input.enable_prompt_expansion === undefined) {
          input.enable_prompt_expansion = true;
        }
      }

      const audioFile = files?.find((f) =>
        getMediaType(f)?.startsWith("audio/"),
      );
      if (audioFile) {
        input.audio_url = await fileToUrl(audioFile);
      }
    }

    // LTX-2 supports seed, other models don't
    if (options.seed !== undefined) {
      if (isLtx2) {
        input.seed = options.seed;
      } else {
        warnings.push({
          type: "unsupported",
          feature: "seed",
          details: "Seed is not supported by this model",
        });
      }
    }

    if (options.resolution !== undefined) {
      warnings.push({
        type: "unsupported",
        feature: "resolution",
        details: "Use aspectRatio instead",
      });
    }

    // LTX-2 supports fps configuration
    if (options.fps !== undefined) {
      if (isLtx2) {
        input.fps = options.fps;
      } else {
        warnings.push({
          type: "unsupported",
          feature: "fps",
          details: "FPS is not configurable for this model",
        });
      }
    }

    const stableKey =
      fileHashes.length > 0
        ? JSON.stringify({
            endpoint,
            prompt,
            duration,
            aspectRatio,
            providerOptions,
            modelId: this.modelId,
            fileHashes,
          })
        : undefined;

    const result = await executeWithQueueRecovery<{ data: unknown }>(
      endpoint,
      input,
      { logs: true, ...(stableKey != null ? { stableKey } : {}) },
    );

    const data = result.data as { video?: { url?: string } };
    const videoUrl = data?.video?.url;

    if (!videoUrl) {
      throw new Error("No video URL in fal response");
    }

    const videoResponse = await fetch(videoUrl, {
      ...(abortSignal != null ? { signal: abortSignal } : {}),
    });
    const videoBuffer = await videoResponse.arrayBuffer();

    return {
      videos: [new Uint8Array(videoBuffer)],
      warnings,
      response: {
        timestamp: new Date(),
        modelId: this.modelId,
        headers: undefined,
      },
    };
  }

  private resolveEndpoint(hasImage: boolean): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    const mapping = VIDEO_MODELS[this.modelId];
    if (mapping) {
      return hasImage ? mapping.i2v : mapping.t2v;
    }

    return this.modelId;
  }

  private resolveLipsyncEndpoint(): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    return LIPSYNC_MODELS[this.modelId] ?? this.modelId;
  }

  private resolveMotionControlEndpoint(): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    return MOTION_CONTROL_MODELS[this.modelId] ?? this.modelId;
  }

  private resolveVideoEditEndpoint(): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    return VIDEO_EDIT_MODELS[this.modelId] ?? this.modelId;
  }

  private resolveVideoUpscaleEndpoint(): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    return VIDEO_UPSCALE_MODELS[this.modelId] ?? this.modelId;
  }

  private resolveReferenceVideoEndpoint(): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    return REFERENCE_VIDEO_MODELS[this.modelId] ?? this.modelId;
  }

  private resolveV2VReferenceEndpoint(): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    return V2V_REFERENCE_MODELS[this.modelId] ?? this.modelId;
  }

  private resolveKeyframesEndpoint(): string {
    if (this.modelId.startsWith("raw:")) {
      return this.modelId.slice(4);
    }

    return KEYFRAMES_VIDEO_MODELS[this.modelId] ?? this.modelId;
  }
}

class FalImageModel implements ImageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "fal";
  readonly modelId: string;
  readonly maxImagesPerCall = 4;

  constructor(modelId: string) {
    this.modelId = modelId;
  }

  async doGenerate(options: ImageModelV3CallOptions) {
    const {
      prompt,
      n,
      size,
      aspectRatio,
      seed,
      files,
      providerOptions,
      abortSignal,
    } = options;
    const warnings: SharedV3Warning[] = [];

    // Normalize _ → - once so prod canonical names (nano_banana_pro) match
    // the hyphenated keys in IMAGE_MODELS / IMAGE_SIZE_MODELS / etc.
    const id = normalizeModelId(this.modelId);
    const isQwenAngles = QWEN_ANGLES_MODELS.has(id);

    const input: Record<string, unknown> = {
      num_images: n ?? 1,
      ...(providerOptions?.fal ?? {}),
    };

    // Qwen Angles uses additional_prompt instead of prompt
    if (isQwenAngles) {
      if (prompt) {
        input.additional_prompt = prompt;
      }
      // Qwen Angles supports "regular" or "none" acceleration, not "high"
      if (!input.acceleration) {
        input.acceleration = "regular";
      }
    } else {
      input.prompt = prompt;
      // Use high acceleration for faster queue processing on supported models
      // (flux-schnell). Strict-schema models (Ideogram) reject the field.
      if (supportsImageAcceleration(id)) {
        input.acceleration = "high";
      }
    }

    const usesImageSize = IMAGE_SIZE_MODELS.has(id);

    if (size) {
      // size format is "{width}x{height}"
      const [width, height] = size.split("x").map(Number);
      if (usesImageSize) {
        input.image_size = { width, height };
      } else {
        input.image_size = size;
      }
    }

    if (aspectRatio) {
      if (isQwenAngles) {
        // Convert aspect ratio to image_size dimensions for Qwen Angles
        if (!input.image_size) {
          const qwenSize = ASPECT_RATIO_TO_QWEN_SIZE[aspectRatio];
          if (qwenSize) {
            input.image_size = qwenSize;
          } else {
            warnings.push({
              type: "unsupported",
              feature: "aspectRatio",
              details: `Aspect ratio "${aspectRatio}" not supported for qwen-angles, use one of: ${Object.keys(ASPECT_RATIO_TO_QWEN_SIZE).join(", ")}`,
            });
          }
        }
      } else if (usesImageSize) {
        // Convert aspect ratio to image_size enum for models that require it
        // Only set if size wasn't already provided
        if (!input.image_size) {
          const imageSizeEnum = ASPECT_RATIO_TO_IMAGE_SIZE[aspectRatio];
          if (imageSizeEnum) {
            input.image_size = imageSizeEnum;
          } else {
            warnings.push({
              type: "unsupported",
              feature: "aspectRatio",
              details: `Aspect ratio "${aspectRatio}" not supported, use one of: ${Object.keys(ASPECT_RATIO_TO_IMAGE_SIZE).join(", ")}`,
            });
          }
        }
      } else {
        input.aspect_ratio = aspectRatio;
      }
    }

    if (seed !== undefined) {
      input.seed = seed;
    }

    const hasFiles = files && files.length > 0;

    let stableKey: string | undefined;
    if (hasFiles && files) {
      const fileHashes = await computeFileHashes(files);
      const imageUrls = await pMap(files, fileToUrl, { concurrency: 2 });
      // image_urls / image_url / image_url + reference_image_urls per model
      applyImageFileInputs(id, input, imageUrls);
      // Compute stable key after files are resolved
      const finalEndpointForKey = this.resolveEndpoint(hasFiles);
      stableKey = JSON.stringify({
        endpoint: finalEndpointForKey,
        prompt,
        n,
        size,
        aspectRatio,
        seed,
        providerOptions,
        modelId: this.modelId,
        fileHashes,
      });
    }

    if (isQwenAngles && !input.image_urls) {
      throw new Error("qwen-angles requires at least one image file");
    }

    const hasImageUrls =
      hasFiles ||
      !!(providerOptions?.fal as Record<string, unknown>)?.image_urls;
    if (hasImageUrls) {
      if (!files && !isQwenAngles) {
        throw new Error("No files provided");
      }
    }

    // Resolve endpoint after file processing so dual-endpoint models
    // (e.g. nano-banana-2 vs nano-banana-2/edit) route correctly
    const finalEndpoint = this.resolveEndpoint(hasFiles);

    const result = await executeWithQueueRecovery<{ data: unknown }>(
      finalEndpoint,
      input,
      { logs: true, ...(stableKey != null ? { stableKey } : {}) },
    );

    const data = result.data as {
      images?: Array<{ url?: string }>;
      image?: { url?: string };
    };
    // Upscale models return singular `image`, generation models return `images` array
    const images = data?.images ?? (data?.image ? [data.image] : []);

    if (images.length === 0) {
      throw new Error("No images in fal response");
    }

    const imageBuffers = await Promise.all(
      images.map(async (img) => {
        if (!img.url) throw new Error("Image URL is missing");
        const response = await fetch(img.url, {
          ...(abortSignal != null ? { signal: abortSignal } : {}),
        });
        return new Uint8Array(await response.arrayBuffer());
      }),
    );

    return {
      images: imageBuffers,
      warnings,
      response: {
        timestamp: new Date(),
        modelId: this.modelId,
        headers: undefined,
      },
    };
  }

  private resolveEndpoint(hasFiles?: boolean): string {
    return resolveImageEndpoint(this.modelId, hasFiles);
  }
}

class FalTranscriptionModel implements TranscriptionModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "fal";
  readonly modelId: string;

  constructor(modelId: string) {
    this.modelId = modelId;
  }

  async doGenerate(options: TranscriptionModelV3CallOptions) {
    const { audio, providerOptions } = options;
    const warnings: SharedV3Warning[] = [];

    const endpoint = TRANSCRIPTION_MODELS[this.modelId] ?? this.modelId;

    const audioBytes =
      typeof audio === "string"
        ? Uint8Array.from(atob(audio), (c) => c.charCodeAt(0))
        : audio;

    const audioUrl = await uploadBuffer(audioBytes);

    const input: Record<string, unknown> = {
      audio_url: audioUrl,
      task: "transcribe",
      ...(providerOptions?.fal ?? {}),
    };

    const result = await fal.subscribe(endpoint, {
      input,
      logs: true,
    });

    const data = result.data as {
      text?: string;
      chunks?: Array<{ timestamp: [number, number]; text: string }>;
      language?: string;
    };

    return {
      text: data?.text ?? "",
      segments: (data?.chunks ?? []).map((chunk) => ({
        text: chunk.text,
        startSecond: chunk.timestamp[0],
        endSecond: chunk.timestamp[1],
      })),
      language: data?.language,
      durationInSeconds: undefined,
      warnings,
      response: {
        timestamp: new Date(),
        modelId: this.modelId,
      },
    };
  }
}

export interface FalProviderSettings {
  apiKey?: string;
}

export interface FalProvider extends ProviderV3 {
  videoModel(modelId: string): VideoModelV3;
  imageModel(modelId: string): ImageModelV3;
  transcriptionModel(modelId: string): TranscriptionModelV3;
}

export function createFal(settings: FalProviderSettings = {}): FalProvider {
  const apiKey =
    settings.apiKey ?? process.env.FAL_API_KEY ?? process.env.FAL_KEY;
  if (apiKey) {
    fal.config({ credentials: apiKey });
  }

  return {
    specificationVersion: "v3",
    videoModel(modelId: string): FalVideoModel {
      return new FalVideoModel(modelId);
    },
    imageModel(modelId: string): FalImageModel {
      return new FalImageModel(modelId);
    },
    transcriptionModel(modelId: string): FalTranscriptionModel {
      return new FalTranscriptionModel(modelId);
    },
    languageModel(modelId: string): LanguageModelV3 {
      throw new NoSuchModelError({
        modelId,
        modelType: "languageModel",
      });
    },
    embeddingModel(modelId: string): EmbeddingModelV3 {
      throw new NoSuchModelError({
        modelId,
        modelType: "embeddingModel",
      });
    },
  };
}

export const fal_provider = createFal();
export { fal_provider as fal };
