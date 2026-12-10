import { describe, expect, test } from "bun:test";
import { resolveImageEndpoint } from "../ai-sdk/providers/fal";
import { DEFAULT_FAL_IMAGE_MODEL, falImageSizeInput } from "./fal";

describe("generateImage defaults to Nano Banana 3", () => {
  test("the default alias resolves to Google's fal endpoint", () => {
    expect(DEFAULT_FAL_IMAGE_MODEL).toBe("nano-banana-3");
    expect(resolveImageEndpoint(DEFAULT_FAL_IMAGE_MODEL)).toBe(
      "google/nano-banana-3",
    );
  });

  test("Nano Banana 3 gets an aspect ratio, never image_size", () => {
    const m = "google/nano-banana-3";
    expect(falImageSizeInput(m, "a fox")).toEqual({
      prompt: "a fox",
      aspect_ratio: "4:3",
    });
    expect(falImageSizeInput(m, "a fox", "portrait_16_9")).toEqual({
      prompt: "a fox",
      aspect_ratio: "9:16",
    });
    expect(falImageSizeInput(m, "a fox", "square_hd")).toEqual({
      prompt: "a fox",
      aspect_ratio: "1:1",
    });
    expect(falImageSizeInput(m, "a fox", "21:9")).toEqual({
      prompt: "a fox",
      aspect_ratio: "21:9",
    });
    expect(falImageSizeInput(m, "a fox", "huge")).toEqual({
      prompt: "a fox",
      aspect_ratio: "4:3",
    });
  });

  test("other models keep image_size as before", () => {
    expect(falImageSizeInput("fal-ai/flux-pro/v1.1", "a fox")).toEqual({
      prompt: "a fox",
      image_size: "landscape_4_3",
    });
    expect(falImageSizeInput("fal-ai/flux/dev", "a fox", "square_hd")).toEqual({
      prompt: "a fox",
      image_size: "square_hd",
    });
  });
});
