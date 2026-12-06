/**
 * Model definitions index
 */

import type {
  ModelDefinition,
  PricingParams,
  ProviderPricing,
} from "../../core/schema/types";

export { definition as sixtydbTts } from "./60db";
export { definition as elevenlabsTts } from "./elevenlabs";
export { definition as flux } from "./flux";
export { definition as gptImage25 } from "./gpt-image-2-5";
export { definition as heygenAvatar } from "./heygen";
export { definition as ideogramV45 } from "./ideogram-v4-5";
export {
  definition as kling,
  kling4kDefinition as kling4k,
  kling4kRefDefinition as kling4kRef,
  klingRefDefinition as klingRef,
  klingV2VRefDefinition as klingV2VRef,
  klingV3MotionDefinition as klingV3Motion,
  klingV3MotionStdDefinition as klingV3MotionStd,
} from "./kling";
export {
  klingV4Definition as klingV4,
  klingV4EditDefinition as klingV4Edit,
  klingV4FlashDefinition as klingV4Flash,
  klingV4FlashRefDefinition as klingV4FlashRef,
  klingV4KeyframesDefinition as klingV4Keyframes,
  klingV4RefDefinition as klingV4Ref,
} from "./kling-v4";
export { definition as llama } from "./llama";
export { definition as ltxA2v } from "./ltx-a2v";
export {
  allMagnificDefinitions,
  magnificAudioIsolationDefinition,
  magnificExpandDefinition,
  magnificMusicDefinition,
  magnificMysticDefinition,
  magnificRelightDefinition,
  magnificRemoveBgDefinition,
  magnificSoundEffectsDefinition,
  magnificStyleTransferDefinition,
  magnificUpscaleCreativeDefinition,
  magnificUpscalePrecisionDefinition,
  magnificVfxDefinition,
} from "./magnific";
export {
  imageToVideoDefinition as minimaxH3MaxImageToVideo,
  referenceToVideoDefinition as minimaxH3MaxReferenceToVideo,
  textToVideoDefinition as minimaxH3MaxTextToVideo,
} from "./minimax-h3-max";
export { definition as nanoBanana2 } from "./nano-banana-2";
export { definition as nanoBananaPro } from "./nano-banana-pro";
export {
  definition as omnihuman,
  v2Definition as omnihumanV2,
} from "./omnihuman";
export {
  photaDefinition as phota,
  photaEditDefinition as photaEdit,
  photaEnhanceDefinition as photaEnhance,
} from "./phota";
export { definition as qwenImage2 } from "./qwen-image-2";
export { definition as recraftV4 } from "./recraft-v4";
export { definition as reve } from "./reve";
export {
  definition as seedance2Preview,
  fastDefinition as seedance2FastPreview,
} from "./seedance";
export { definition as sonauto } from "./sonauto";
export { definition as soul } from "./soul";
export { definition as veedFabric } from "./veed-fabric";
export { definition as wan } from "./wan";
export { definition as whisper } from "./whisper";

// All model definitions for auto-loading
import { definition as sixtydbDefinition } from "./60db";
import { definition as elevenlabsDefinition } from "./elevenlabs";
import { definition as fluxDefinition } from "./flux";
import { definition as gptImage25Definition } from "./gpt-image-2-5";
import { definition as heygenAvatarDefinition } from "./heygen";
import { definition as ideogramV45Definition } from "./ideogram-v4-5";
import {
  kling4kDefinition,
  kling4kRefDefinition,
  definition as klingDefinition,
  klingRefDefinition,
  klingV2VRefDefinition,
  klingV3MotionDefinition,
  klingV3MotionStdDefinition,
} from "./kling";
import {
  klingV4Definition,
  klingV4EditDefinition,
  klingV4FlashDefinition,
  klingV4FlashRefDefinition,
  klingV4KeyframesDefinition,
  klingV4RefDefinition,
} from "./kling-v4";
import { definition as llamaDefinition } from "./llama";
import { definition as ltxA2vDefinition } from "./ltx-a2v";
import { allMagnificDefinitions } from "./magnific";
import {
  imageToVideoDefinition as minimaxH3MaxImageToVideoDefinition,
  referenceToVideoDefinition as minimaxH3MaxReferenceToVideoDefinition,
  textToVideoDefinition as minimaxH3MaxTextToVideoDefinition,
} from "./minimax-h3-max";
import { definition as nanoBanana2Definition } from "./nano-banana-2";
import { definition as nanoBananaProDefinition } from "./nano-banana-pro";
import {
  definition as omnihumanDefinition,
  v2Definition as omnihumanV2Definition,
} from "./omnihuman";
import {
  photaDefinition,
  photaEditDefinition,
  photaEnhanceDefinition,
} from "./phota";
import { definition as qwenImage2Definition } from "./qwen-image-2";
import { definition as recraftV4Definition } from "./recraft-v4";
import { definition as reveDefinition } from "./reve";
import {
  fastDefinition as seedance2FastPreviewDefinition,
  definition as seedance2PreviewDefinition,
} from "./seedance";
import { definition as sonautoDefinition } from "./sonauto";
import { definition as soulDefinition } from "./soul";
import { definition as veedFabricDefinition } from "./veed-fabric";
import { definition as wanDefinition } from "./wan";
import { definition as whisperDefinition } from "./whisper";

export const allModels = [
  klingDefinition,
  kling4kDefinition,
  klingRefDefinition,
  kling4kRefDefinition,
  klingV2VRefDefinition,
  klingV3MotionDefinition,
  klingV3MotionStdDefinition,
  klingV4Definition,
  klingV4FlashDefinition,
  klingV4RefDefinition,
  klingV4FlashRefDefinition,
  klingV4KeyframesDefinition,
  klingV4EditDefinition,
  fluxDefinition,
  gptImage25Definition,
  ideogramV45Definition,
  nanoBananaProDefinition,
  nanoBanana2Definition,
  qwenImage2Definition,
  recraftV4Definition,
  photaDefinition,
  photaEditDefinition,
  photaEnhanceDefinition,
  reveDefinition,
  wanDefinition,
  omnihumanDefinition,
  omnihumanV2Definition,
  ltxA2vDefinition,
  minimaxH3MaxTextToVideoDefinition,
  minimaxH3MaxImageToVideoDefinition,
  minimaxH3MaxReferenceToVideoDefinition,
  veedFabricDefinition,
  whisperDefinition,
  elevenlabsDefinition,
  sixtydbDefinition,
  soulDefinition,
  seedance2PreviewDefinition,
  seedance2FastPreviewDefinition,
  sonautoDefinition,
  llamaDefinition,
  heygenAvatarDefinition,
  ...allMagnificDefinitions,
];

// ---------------------------------------------------------------------------
// Pricing utilities
// ---------------------------------------------------------------------------

/** Look up the ProviderPricing formula for a model+provider pair. */
export function getModelPricing(
  modelName: string,
  provider: string,
): ProviderPricing | null {
  const model = allModels.find((m) => m.name === modelName);
  return model?.pricing?.[provider] ?? null;
}

/**
 * Calculate the raw provider cost (USD) for a model+provider given params.
 * Returns null if the model has no pricing formula for the given provider.
 */
export function calculateProviderCost(
  modelName: string,
  provider: string,
  params: PricingParams,
): number | null {
  const pricing = getModelPricing(modelName, provider);
  return pricing ? pricing.calculate(params) : null;
}

/**
 * Get the pricing bounds (min/max USD) for a model+provider.
 * Useful for UI estimation and x402 payment headers.
 */
export function getModelPricingBounds(
  modelName: string,
  provider: string,
): { minUsd: number; maxUsd: number } | null {
  const pricing = getModelPricing(modelName, provider);
  return pricing ? { minUsd: pricing.minUsd, maxUsd: pricing.maxUsd } : null;
}
