import { test, beforeEach, afterEach } from "bun:test";
import assert from "node:assert/strict";
import { PixelRouterProvider } from "./pixelrouter";
const key = "pr_test_" + "a".repeat(48);

let previousCap: string | undefined;
beforeEach(() => {
  previousCap = process.env.PIXELROUTER_MAX_USD;
  process.env.PIXELROUTER_MAX_USD = "0.25";
});
afterEach(() => {
  if (previousCap === undefined) delete process.env.PIXELROUTER_MAX_USD;
  else process.env.PIXELROUTER_MAX_USD = previousCap;
});

async function exercise() {
  const provider = new PixelRouterProvider({ apiKey: key });
  const id = await provider.submit("auto", { type: "image", prompt: "lake" });
  assert.equal((await provider.getStatus(id)).status, "completed");
  assert.equal(
    ((await provider.getResult(id)) as { url: string }).url,
    "https://pixelrouter.ai/media/art.png",
  );
  assert.equal((await provider.textToVideo("lake")).model, "fixture/video");
}

test("Pixel Router verifies the receipt and never repeats an uncertain POST", async () => {
  const original = globalThis.fetch;
  const oldKey = process.env.PIXELROUTER_API_KEY;
  process.env.PIXELROUTER_API_KEY = key;
  let count = 0;
  let price = 0.05;
  let lost = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, "error");
    if (url.startsWith("https://pixelrouter.ai/media/")) {
      assert.ok(!headers.has("Authorization"));
      return new Response(
        Uint8Array.from(
          url.endsWith(".png")
            ? [137, 80, 78, 71, 13, 10, 26, 10]
            : [0, 0, 0, 24, 102, 116, 121, 112],
        ),
      );
    }
    assert.equal(headers.get("authorization"), "Bearer " + key);
    const { model, type, max_cost } = JSON.parse(String(init?.body));
    const quote = {
      sandbox: true,
      type,
      model: "fixture/" + type,
      cost_usd: price,
    };
    if (url === "https://pixelrouter.ai/v1/quotes") return Response.json(quote);
    assert.equal(url, "https://pixelrouter.ai/v1/generations");
    assert.ok(headers.get("idempotency-key"));
    assert.equal(model, quote.model);
    assert.equal(max_cost, price);
    count++;
    if (lost) throw new Error("connection lost");
    return Response.json({
      ...quote,
      status: "completed",
      id: "gen_00000000-0000-0000-0000-000000000001",
      output: type === "image" ? "/media/art.png" : "/media/art.mp4",
    });
  };
  try {
    await exercise();
    assert.equal(count, 2);
    price = 1;
    await assert.rejects(exercise, /over-budget/);
    assert.equal(count, 2);
    price = 0.05;
    lost = true;
    await assert.rejects(exercise, /uncertain/);
    assert.equal(count, 2 + 1);
  } finally {
    globalThis.fetch = original;
    if (oldKey === undefined) delete process.env.PIXELROUTER_API_KEY;
    else process.env.PIXELROUTER_API_KEY = oldKey;
  }
});

test("queue shares polls, preserves failure and keeps outstanding tickets", async () => {
  const original = globalThis.fetch;
  let submissions = 0;
  let polls = 0;
  const input = { type: "image", prompt: "lake" };
  const meta = {
    sandbox: true,
    type: "image",
    model: "fixture/image",
    cost_usd: 0.05,
  };
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/quotes")) return Response.json(meta);
    if (path.endsWith("/generations")) {
      submissions++;
      return Response.json({
        sandbox: true,
        id: "gen_" + crypto.randomUUID(),
        status: "pending",
      });
    }
    polls++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return Response.json({
      sandbox: true,
      id: path.split("/").pop(),
      status: "failed",
    });
  };
  try {
    const provider = new PixelRouterProvider({ apiKey: key });
    const first = await provider.submit(meta.model, input);
    assert.equal((await provider.getStatus(first)).status, "processing");
    for (let i = 1; i < 256; i++) await provider.submit(meta.model, input);
    await assert.rejects(provider.submit(meta.model, input), /Collect/);
    assert.equal(submissions, 256);
    const results = await Promise.all([
      provider.getStatus(first),
      provider.getStatus(first),
    ]);
    assert.deepEqual(
      results.map((r) => r.status),
      ["failed", "failed"],
    );
    assert.equal(polls, 1);
    await assert.rejects(provider.getResult(first), /failed/);
    await provider.submit(meta.model, input);
    assert.equal(submissions, 257);
  } finally {
    globalThis.fetch = original;
  }
});

test("direct calls respect timeouts and distinguish terminal failure", async () => {
  const original = globalThis.fetch;
  let status = "failed";
  globalThis.fetch = async (url) =>
    Response.json(
      String(url).endsWith("/quotes")
        ? {
            sandbox: true,
            type: "video",
            model: "fixture/video",
            cost_usd: 0.05,
          }
        : { sandbox: true, status, id: "gen_" + crypto.randomUUID() },
    );
  try {
    const provider = new PixelRouterProvider({ apiKey: key, timeout: 100 });
    await assert.rejects(provider.textToVideo("lake"), /job .* failed/);
    status = "pending";
    const start = Date.now();
    await assert.rejects(provider.textToVideo("lake"), /before retrying/);
    assert.ok(Date.now() - start < 1000);
  } finally {
    globalThis.fetch = original;
  }
});

test("invalid terminal outputs can be collected, while transport errors keep the ticket", async () => {
  const original = globalThis.fetch;
  const provider = new PixelRouterProvider({ apiKey: key });
  const id = "gen_" + crypto.randomUUID();
  const quote = {
    sandbox: true,
    model: "fixture/image",
    type: "image",
    cost_usd: 0.05,
  };
  let polls = 0;
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/quotes")) return Response.json(quote);
    if (path.endsWith("/generations"))
      return Response.json({ id, sandbox: true, status: "pending" });
    if (++polls === 1) throw new Error("interrupted");
    return Response.json({
      ...quote,
      id,
      status: "completed",
      output: "https://example.com/untrusted.png",
    });
  };
  try {
    await provider.submit(quote.model, { prompt: "lake", type: "image" });
    assert.equal((await provider.getStatus(id)).status, "processing");
    await assert.rejects(provider.getResult(id), /before retrying/);
    assert.equal((await provider.getStatus(id)).status, "failed");
    await assert.rejects(provider.getResult(id), /Rejected output/);
    await assert.rejects(provider.getStatus(id), /Unknown Pixel Router job/);
    assert.equal(polls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test("status-only consumers can complete more than a full queue without evicting pending tickets", async () => {
  const original = globalThis.fetch;
  const provider = new PixelRouterProvider({ apiKey: key });
  const quote = {
    sandbox: true,
    model: "fixture/image",
    type: "image",
    cost_usd: 0.05,
  };
  let count = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/quotes")) return Response.json(quote);
    const status =
      count++ === 0 ? "pending" : count % 2 ? "completed" : "failed";
    return Response.json({
      ...quote,
      status,
      id: "gen_" + crypto.randomUUID(),
      output: "/media/test.png",
    });
  };
  try {
    const input = { prompt: "lake", type: "image" };
    const pending = await provider.submit(quote.model, input);
    let last = "";
    for (let i = 0; i < 258; i++) {
      last = await provider.submit(quote.model, input);
      const result = await provider.getStatus(last);
      assert.equal(result.status, i % 2 ? "completed" : "failed");
    }
    assert.equal((await provider.getStatus(pending)).status, "processing");
    assert.ok(await provider.getResult(last));
  } finally {
    globalThis.fetch = original;
  }
});

test("only one concurrent collector receives a completed result", async () => {
  const original = globalThis.fetch;
  const provider = new PixelRouterProvider({ apiKey: key });
  const quote = {
    sandbox: true,
    type: "image",
    model: "fixture/image",
    cost_usd: 0.05,
  };
  globalThis.fetch = async () =>
    Response.json({
      ...quote,
      id: "gen_" + crypto.randomUUID(),
      status: "completed",
      output: "/media/art.png",
    });
  try {
    const id = await provider.submit(quote.model, {
      type: "image",
      prompt: "lake",
    });
    const results = await Promise.allSettled([
      provider.getResult(id),
      provider.getResult(id),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    await assert.rejects(provider.getStatus(id), /Unknown/);
  } finally {
    globalThis.fetch = original;
  }
});

test("uncertain submissions and abandoned jobs hold capacity through the upstream deadline", async () => {
  const original = globalThis.fetch;
  const now = Date.now;
  const provider = new PixelRouterProvider({ apiKey: key });
  const quote = {
    sandbox: true,
    type: "image",
    model: "fixture/image",
    cost_usd: 0.05,
  };
  const submit = () =>
    provider.submit(quote.model, { type: "image", prompt: "lake" });
  let posts = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/quotes")) return Response.json(quote);
    if (++posts === 1) throw new Error("lost response");
    return Response.json({
      sandbox: true,
      id: "gen_" + crypto.randomUUID(),
      status: "pending",
    });
  };
  try {
    await assert.rejects(submit, /uncertain.*[0-9a-f-]{36}/);
    for (let i = 1; i < 256; i++) await submit();
    await assert.rejects(submit, /Collect/);
    assert.equal(posts, 256);
    Date.now = () => now() + 96 * 60_000;
    await submit();
    assert.equal(posts, 257);
  } finally {
    Date.now = now;
    globalThis.fetch = original;
  }
});

test("an executor keeps polling the same receipt after an interrupted GET", async () => {
  const original = globalThis.fetch;
  const provider = new PixelRouterProvider({ apiKey: key });
  const quote = {
    sandbox: true,
    type: "image",
    model: "fixture/image",
    cost_usd: 0.05,
  };
  const id = "gen_" + crypto.randomUUID();
  let posts = 0,
    polls = 0;
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/quotes")) return Response.json(quote);
    if (path.endsWith("/generations")) {
      posts++;
      return Response.json({ sandbox: true, id, status: "pending" });
    }
    assert.equal(path, "/v1/generations/" + id);
    if (++polls === 1) throw new Error("connection reset");
    return Response.json({
      ...quote,
      id,
      status: "completed",
      output: "/media/art.png",
    });
  };
  try {
    await provider.submit(quote.model, { type: "image", prompt: "lake" });
    assert.equal((await provider.getStatus(id)).status, "processing");
    assert.equal((await provider.getStatus(id)).status, "processing");
    assert.equal((await provider.getStatus(id)).status, "completed");
    assert.equal(posts, 1);
    assert.equal(polls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test("a reservation expiring cannot turn a receipt outage into a terminal failure", async () => {
  const original = globalThis.fetch;
  const now = Date.now;
  const provider = new PixelRouterProvider({ apiKey: key });
  const quote = {
    sandbox: true,
    type: "image",
    model: "fixture/image",
    cost_usd: 0.05,
  };
  const submit = () =>
    provider.submit(quote.model, { type: "image", prompt: "lake" });
  let posts = 0;
  let offline = true;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/quotes")) return Response.json(quote);
    if (!String(url).endsWith("/generations")) {
      if (offline) throw new Error("offline");
      return Response.json({
        ...quote,
        id: String(url).split("/").pop(),
        status: "completed",
        output: "/media/art.png",
      });
    }
    return Response.json({
      ...quote,
      id: "gen_" + crypto.randomUUID(),
      status: posts++ === 0 ? "completed" : "pending",
      output: "/media/art.png",
    });
  };
  try {
    const done = await submit();
    const lost = await submit();
    const interrupted = await submit();
    for (const id of [lost, interrupted])
      assert.equal((await provider.getStatus(id)).status, "processing");
    Date.now = () => now() + 96 * 60_000;
    await submit();
    assert.equal((await provider.getStatus(done)).status, "completed");
    assert.ok(await provider.getResult(done));
    assert.equal((await provider.getStatus(lost)).status, "processing");
    await assert.rejects(provider.getResult(lost), new RegExp(lost));
    await assert.rejects(
      provider.getResult(interrupted),
      new RegExp(interrupted),
    );
    offline = false;
    assert.equal((await provider.getStatus(lost)).status, "completed");
    assert.ok(await provider.getResult(lost));
    assert.ok(await provider.getResult(interrupted));
    assert.equal(posts, 4);
  } finally {
    globalThis.fetch = original;
    Date.now = now;
  }
});
