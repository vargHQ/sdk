import { expect, test } from "bun:test";
import { generateVideo } from "../generate-video";
import { createDeftrouter } from "./deftrouter";

const job = `task_${"a".repeat(32)}`;
const root = "https://api.deftrouter.com/v1/videos";
const modelId = "seedance-2.5";
const guard = { maxQuoteUsd: 1, idempotencyKey: "order-1-shot-2" };
const providerOptions = { deftrouter: guard };
const quote = { model: modelId, usd: 1 };
const clip = () =>
  new Response(new Uint8Array([0, 1, 2]), {
    headers: { "Content-Type": "video/mp4" },
  });
function fixture(
  ...steps: (Response | Error | Record<string, unknown> | null)[]
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const ids: string[] = [];
  const client = createDeftrouter({
    apiKey: "test-only",
    fetch: async (url, init) => {
      calls.push({ url, init });
      const result = steps.shift();
      if (result === undefined) throw new Error("unexpected request");
      if (result instanceof Error) throw result;
      return result instanceof Response ? result : Response.json(result);
    },
    onTask: (id) => {
      ids.push(id);
    },
  });
  return {
    client,
    calls,
    ids,
    defaults: {
      model: client.videoModel(modelId),
      prompt: "pan",
      providerOptions,
    },
  };
}
test("one portrait clip: identical quote and order, one scoped key, exact text, resumable ID", async () => {
  const { calls, defaults, ids } = fixture(
    quote,
    { id: job },
    { status: "completed" },
    clip(),
  );
  const prompt = `  ${"水壶 손잡이を映す 🎬\n".repeat(120)}  `;
  const result = await generateVideo({
    ...defaults,
    prompt,
    duration: 8,
    aspectRatio: "9:16",
    seed: 0,
    providerOptions: {
      deftrouter: {
        ...guard,
        resolution: "1080p",
        first_frame: "file_example",
      },
    },
  });
  expect([...result.video.uint8Array]).toEqual([0, 1, 2]);
  expect(ids).toEqual([job]);
  expect(calls.map((c) => [c.init.method, c.url])).toEqual([
    ["POST", `${root}/quote`],
    ["POST", root],
    ["GET", `${root}/${job}`],
    ["GET", `${root}/${job}/content`],
  ]);
  expect(calls[0]?.init.body).toBe(calls[1]?.init.body);
  expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
    prompt,
    model: modelId,
    duration: 8,
    aspect_ratio: "9:16",
    seed: 0,
    resolution: "1080p",
    first_frame: "file_example",
  });
  expect(
    calls.map((c) => new Headers(c.init.headers).get("Idempotency-Key")),
  ).toEqual([null, guard.idempotencyKey, null, null]);
  for (const c of calls) {
    expect(new Headers(c.init.headers).get("Authorization")).toBe(
      "Bearer test-only",
    );
    expect(c.init.redirect).toBe("error");
  }
});
test("a second model uses its own native options, without default geometry", async () => {
  const { client, calls, defaults } = fixture(
    { model: "magi-2", usd: 0.54 },
    { id: job },
    { status: "completed" },
    clip(),
  );
  await generateVideo({
    ...defaults,
    model: client.videoModel("magi-2"),
    duration: 6,
    providerOptions: { deftrouter: { ...guard, resolution: "1080p" } },
  });
  expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
    model: "magi-2",
    prompt: "pan",
    duration: 6,
    resolution: "1080p",
  });
});
test("no job above budget or with an untrusted quote", async () => {
  for (const bad of [
    null,
    {},
    { ...quote, model: "wrong" },
    { ...quote, usd: 1.001 },
    { ...quote, usd: 0 },
    { ...quote, usd: "1" },
    { ...quote, usd: -1 },
    new Response("", { status: 401 }),
  ]) {
    const { calls, defaults } = fixture(bad);
    await expect(generateVideo(defaults)).rejects.toThrow();
    expect(calls.map((c) => c.url)).toEqual([`${root}/quote`]);
  }
});
test("missing guard, invalid key, duplicate fields and unsupported inputs make zero calls", async () => {
  const { calls, defaults } = fixture();
  for (const invalid of [
    {},
    { ...guard, idempotencyKey: "bad key" },
    { ...guard, model: "other" },
    { ...guard, prompt: "override" },
    { ...guard, maxQuoteUsd: NaN },
  ]) {
    await expect(
      generateVideo({ ...defaults, providerOptions: { deftrouter: invalid } }),
    ).rejects.toThrow();
  }
  for (const invalid of [
    { n: 2 },
    { fps: 24 },
    { headers: { Authorization: "override" } },
    { prompt: { images: new Uint8Array([0]) } },
  ]) {
    await expect(generateVideo({ ...defaults, ...invalid })).rejects.toThrow();
  }
  expect(calls).toHaveLength(0);
});
test("ambiguous submission is never automatically resubmitted", async () => {
  for (const result of [
    new Error("lost response"),
    new Response("", { status: 504 }),
    { id: "../malformed" },
  ]) {
    const { calls, defaults, ids } = fixture(quote, result);
    await expect(generateVideo(defaults)).rejects.toThrow(
      /No confirmed task ID/,
    );
    expect(calls).toHaveLength(2);
    expect(ids).toHaveLength(0);
  }
});
test("recover after a polling error by ID with only GETs", async () => {
  const { calls, defaults, client, ids } = fixture(
    quote,
    { id: job },
    new Error("lost"),
    { status: "completed" },
    clip(),
  );
  await expect(generateVideo(defaults)).rejects.toThrow(job);
  expect(ids).toEqual([job]);
  expect([...(await client.resume(job))]).toEqual([0, 1, 2]);
  expect(calls.map((c) => c.init.method)).toEqual([
    "POST",
    "POST",
    "GET",
    "GET",
    "GET",
  ]);
});
test("rejected or malformed jobs and downloads stop", async () => {
  const { calls, client } = fixture(
    { status: "failed" },
    { status: "unknown" },
    { status: "completed" },
    new Response("html"),
    { status: "completed" },
    new Response("", { headers: { "content-type": "video/mp4" } }),
  );
  await expect(client.resume("../bad")).rejects.toThrow();
  expect(calls).toHaveLength(0);
  for (let i = 0; i < 4; i++)
    await expect(client.resume(job)).rejects.toThrow();
  expect(calls).toHaveLength(6);
});
test("cancellation before quote and during polling never sends another order", async () => {
  const { calls, defaults, client } = fixture({ status: "queued" });
  const controller = new AbortController();
  controller.abort();
  await expect(
    generateVideo({ ...defaults, abortSignal: controller.signal }),
  ).rejects.toThrow();
  expect(calls).toHaveLength(0);
  const stop = new AbortController();
  const pending = client.resume(job, stop.signal);
  await new Promise((r) => setTimeout(r, 10));
  stop.abort();
  await expect(pending).rejects.toThrow();
  expect(calls.map((c) => c.init.method)).toEqual(["GET"]);
});
test("a failed submission keeps the HTTP status for diagnosis", async () => {
  const { calls, defaults } = fixture(quote, new Response("", { status: 429 }));
  const error = await generateVideo(defaults).catch((e: Error) => e);
  if (!(error instanceof Error)) throw new Error("expected rejection");
  expect(error.message).toContain("No confirmed task ID");
  expect(error.cause).toBeInstanceOf(Error);
  expect((error.cause as Error).message).toContain("HTTP 429");
  expect(calls).toHaveLength(2);
});
test("abort while saving the ID preserves it and never polls", async () => {
  const controller = new AbortController();
  const reason = new Error("worker stopped");
  const methods: string[] = [];
  const client = createDeftrouter({
    apiKey: "test-only",
    fetch: async (url, init) => {
      methods.push(init.method ?? "GET");
      return Response.json(url.endsWith("/quote") ? quote : { id: job });
    },
    onTask: () => {
      queueMicrotask(() => controller.abort(reason));
      return new Promise<void>(() => {});
    },
  });
  const error = await generateVideo({
    model: client.videoModel(modelId),
    prompt: "pan",
    providerOptions,
    abortSignal: controller.signal,
  }).catch((e: Error) => e);
  if (!(error instanceof Error)) throw new Error("expected rejection");
  expect(error.message).toContain(job);
  expect(error.cause).toBe(reason);
  expect(methods).toEqual(["POST", "POST"]);
}, 1000);
