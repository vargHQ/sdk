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

test("one operation keeps the account used at the start, even during rotation", async () => {
  const accounts: string[] = [];
  const steps = [
    Response.json(quote),
    Response.json({ id: job }),
    Response.json({ status: "completed" }),
    clip(),
    Response.json({ status: "completed" }),
    clip(),
  ];
  let tenant = "fixture-A";
  const client = createDeftrouter({
    get apiKey() {
      return tenant;
    },
    fetch: async (_url, init) => {
      accounts.push(new Headers(init.headers).get("Authorization") ?? "");
      tenant = accounts.length < 4 ? "fixture-B" : "fixture-C";
      const response = steps.shift();
      if (!response) throw new Error("unexpected request");
      return response;
    },
  });
  await generateVideo({
    model: client.videoModel(modelId),
    prompt: "pan",
    providerOptions,
  });
  // A separate recovery operation starts after a rotation. It must retain
  // its initial account, including during download.
  tenant = "fixture-B";
  await client.resume(job);
  expect(accounts).toEqual([
    ...Array(4).fill("Bearer fixture-A"),
    ...Array(2).fill("Bearer fixture-B"),
  ]);
});

test("gateway and transport interruptions retry only the status GET", async () => {
  const { calls, defaults, ids } = fixture(
    quote,
    { id: job },
    new Response("", { status: 503 }),
    new TypeError("fetch failed"),
    { status: "completed" },
    clip(),
  );
  const bytes = (await generateVideo(defaults)).video.uint8Array;
  expect([...bytes]).toEqual([0, 1, 2]);
  expect(ids).toEqual([job]);
  expect(calls.map((c) => [c.init.method, c.url])).toEqual([
    ["POST", `${root}/quote`],
    ["POST", root],
    ["GET", `${root}/${job}`],
    ["GET", `${root}/${job}`],
    ["GET", `${root}/${job}`],
    ["GET", `${root}/${job}/content`],
  ]);
}, 10000);

test("persistent failures stop after two status retries with the same job", async () => {
  const { calls, client } = fixture(
    ...[502, 503, 504].map((status) => new Response("", { status })),
  );
  await expect(client.resume(job)).rejects.toThrow(job);
  expect(calls.map((c) => c.init.method)).toEqual(["GET", "GET", "GET"]);
}, 10000);

test("an authorization failure or a throttled status lookup stops immediately", async () => {
  for (const status of [401, 403, 429]) {
    const { calls, client } = fixture(new Response("", { status }));
    await expect(client.resume(job)).rejects.toThrow(job);
    expect(calls).toHaveLength(1);
  }
});

test("cancel during a transient status delay stops the retry", async () => {
  const { calls, client } = fixture(new Response("", { status: 503 }));
  const controller = new AbortController();
  const pending = client.resume(job, controller.signal);
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(calls).toHaveLength(1);
});

test("missing credentials reject the resume promise", async () => {
  const client = createDeftrouter({ apiKey: "" });
  const pending = client.resume(job);
  await expect(pending).rejects.toThrow("DEFTROUTER_API_KEY");
});

test("save callbacks keep their settings object as receiver", async () => {
  const steps = [
    Response.json(quote),
    Response.json({ id: job }),
    Response.json({ status: "completed" }),
    clip(),
  ];
  const settings = {
    apiKey: "test-only",
    saved: [] as string[],
    async fetch() {
      const response = steps.shift();
      if (!response) throw new Error("unexpected request");
      return response;
    },
    onTask(id: string) {
      this.saved.push(id);
    },
  };
  const client = createDeftrouter(settings);
  await generateVideo({
    model: client.videoModel(modelId),
    prompt: "pan",
    providerOptions,
  });
  expect(settings.saved).toEqual([job]);
});

test("retry a broken status stream, never malformed status data", async () => {
  const interrupted = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new TypeError("connection closed"));
      },
    }),
  );
  const { calls, client } = fixture(
    interrupted,
    { status: "completed" },
    clip(),
  );
  expect([...(await client.resume(job))]).toEqual([0, 1, 2]);
  expect(calls.map((c) => c.url)).toEqual([
    `${root}/${job}`,
    `${root}/${job}`,
    `${root}/${job}/content`,
  ]);
  for (const invalid of [null, new Response("{"), { status: "cancelled" }]) {
    const f = fixture(invalid);
    await expect(f.client.resume(job)).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  }
}, 6000);

test("never replay a quote, an ambiguous order or a failed download", async () => {
  for (const failure of [
    () => new TypeError("disconnected"),
    () => new Response("", { status: 503 }),
  ]) {
    const first = fixture(failure());
    await expect(generateVideo(first.defaults)).rejects.toThrow();
    expect(first.calls.map((c) => c.url)).toEqual([`${root}/quote`]);
    const second = fixture(quote, failure());
    await expect(generateVideo(second.defaults)).rejects.toThrow(
      "No confirmed task ID",
    );
    expect(second.calls.map((c) => c.url)).toEqual([`${root}/quote`, root]);
    const third = fixture(
      quote,
      { id: job },
      { status: "completed" },
      failure(),
      { status: "completed" },
      clip(),
    );
    await expect(generateVideo(third.defaults)).rejects.toThrow(job);
    expect([...(await third.client.resume(job))]).toEqual([0, 1, 2]);
    expect(third.calls.map((c) => c.init.method)).toEqual([
      "POST",
      "POST",
      "GET",
      "GET",
      "GET",
      "GET",
    ]);
  }
});
