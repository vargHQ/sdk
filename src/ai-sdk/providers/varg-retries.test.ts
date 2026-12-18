/**
 * The varg provider against the offline stand-in API: what it does when a
 * request gets no answer, a 5xx or a 429, and how often it reads a job.
 * Nothing leaves 127.0.0.1 and nothing is charged.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { generateImage } from "ai";
import {
  STUB_PNG,
  type Stub,
  type StubOptions,
  startStub,
} from "../../../examples/api/stub-api";
import { createVarg, vargTiming } from "./varg";

const defaults = { ...vargTiming };
let stub: Stub;

const image = (options: StubOptions = {}) => {
  stub = startStub({ serveOutputs: true, delays: { image: 50 }, ...options });
  const varg = createVarg({ apiKey: "varg_test_stub", baseUrl: stub.url });
  return generateImage({
    model: varg.imageModel("nano_banana_3"),
    prompt: "a red fox",
    maxRetries: 0,
  });
};
const creates = () =>
  stub.requests.filter((r) => r.method === "POST" && r.path === "/v2/image");

beforeEach(() => {
  vargTiming.retryBaseMs = 10;
  spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  Object.assign(vargTiming, defaults);
  await stub?.stop();
});

describe("varg provider, a create that fails for a moment", () => {
  test("a 503 is sent again with the same key and starts one job", async () => {
    const { image: result } = await image({ failCreates: 2 });

    expect([...result.uint8Array]).toEqual([...STUB_PNG]);
    expect(creates().map((r) => r.status)).toEqual([503, 503, 202]);
    expect(new Set(creates().map((r) => r.idempotencyKey)).size).toBe(1);
    expect(stub.jobs).toHaveLength(1);
    expect(stub.chargedCents()).toBe(5);
  }, 20_000);

  test("a create whose answer is lost is sent again and charges once", async () => {
    const { image: result } = await image({ dropFirstCreate: true });

    expect([...result.uint8Array]).toEqual([...STUB_PNG]);
    // The first send started the job; the resend got that same job back.
    expect(creates().map((r) => r.status)).toEqual([0, 200]);
    expect(stub.jobs).toHaveLength(1);
    expect(stub.chargedCents()).toBe(5);
  }, 20_000);

  test("a 503 that does not go away fails after four sends, with no job", async () => {
    const call = image({ failCreates: 10 });

    await expect(call).rejects.toThrow("503");
    expect(creates().map((r) => r.status)).toEqual([503, 503, 503, 503]);
    expect(stub.jobs).toHaveLength(0);
  }, 20_000);

  test("a request the API refuses (400) is not sent again", async () => {
    stub = startStub();
    const varg = createVarg({ apiKey: "varg_test_stub", baseUrl: stub.url });
    const call = generateImage({
      model: varg.imageModel("no_such_model"),
      prompt: "a red fox",
      maxRetries: 0,
    });

    await expect(call).rejects.toThrow();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]?.status).toBeGreaterThanOrEqual(400);
    expect(creates()[0]?.status).toBeLessThan(500);
    expect(stub.jobs).toHaveLength(0);
  }, 20_000);
});

describe("varg provider, waiting for a job", () => {
  test("a failed read does not lose the job", async () => {
    const { image: result } = await image({ failJobReads: 2 });

    expect([...result.uint8Array]).toEqual([...STUB_PNG]);
    const id = stub.jobs[0]?.id ?? "";
    expect(stub.reads(id).map((r) => r.status)).toEqual([502, 502, 200]);
    expect(stub.jobs).toHaveLength(1);
  }, 20_000);

  test("reads that keep failing stop with the job id and how to read it", async () => {
    const call = image({ failJobReads: 100 });

    await expect(call).rejects.toThrow(
      /failed to poll job job_.*GET .*\/jobs\//,
    );
    const id = stub.jobs[0]?.id ?? "";
    // Five tries again after the first failure, then it gives up.
    expect(stub.reads(id)).toHaveLength(6);
  }, 20_000);

  test("one held read is enough on an API that honours ?wait=", async () => {
    await image({ delays: { image: 1500 } });

    const reads = stub.reads(stub.jobs[0]?.id ?? "");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.wait).toBe("30");
  }, 20_000);

  test("an API that ignores ?wait= is read every two seconds, not in a loop", async () => {
    await image({ honourWait: false, delays: { image: 3000 } });

    const reads = stub.reads(stub.jobs[0]?.id ?? "");
    // 3 seconds of work: reads at 0, 2 and 4 s.
    expect(reads.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < reads.length; i++) {
      expect(
        (reads[i]?.at ?? 0) - (reads[i - 1]?.at ?? 0),
      ).toBeGreaterThanOrEqual(1900);
    }
  }, 20_000);
});

describe("varg provider, downloading the result", () => {
  test("a download that fails once is tried again", async () => {
    const { image: result } = await image({ failDownloads: 1 });

    expect([...result.uint8Array]).toEqual([...STUB_PNG]);
    expect(stub.jobs).toHaveLength(1);
  }, 20_000);

  test("a download that breaks off mid-body is tried again", async () => {
    const { image: result } = await image({ breakDownloads: 1 });

    expect([...result.uint8Array]).toEqual([...STUB_PNG]);
    expect(stub.jobs).toHaveLength(1);
  }, 20_000);
});
