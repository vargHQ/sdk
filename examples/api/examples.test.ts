/**
 * Runs every example in this folder against an offline stand-in for the varg
 * API (stub-api.ts), under Bun and under Node.js, and checks what each one
 * asked the API to do: the right endpoints, the right bodies, and never two
 * paid jobs for one request.
 *
 *   bun test examples/api
 *
 * Nothing here calls api.varg.ai and nothing is charged.
 *
 * 07 imports the `vargai` package. Here it runs under Bun, against the
 * sources. Its Node.js run needs the built package, so it is part of
 * scripts/smoke-node.mjs, which installs the packed tarball first.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STUB_PNG, type Stub, type StubOptions, startStub } from "./stub-api";
import { api, createJob, VargError, waitForJob } from "./varg.mjs";

const DIR = import.meta.dir;
const NODE = Bun.which("node");
const RUNTIMES = [
  { name: "bun", bin: process.execPath as string | null },
  { name: "node", bin: NODE },
];
if (!NODE) {
  console.warn(
    "SKIPPED: `node` is not on PATH, so the Node.js runs of the examples are skipped.",
  );
}

let stub: Stub;
const serve = (options: StubOptions = {}) => {
  stub = startStub(options);
  return stub;
};

afterEach(async () => {
  mock.restore();
  if (!stub) return;
  // The rule every example must keep: one request, at most one paid job.
  const paid = stub
    .paidJobs()
    .map((job) => JSON.stringify([job.tool, job.body]));
  expect(new Set(paid).size).toBe(paid.length);
  const keys = stub.jobs.map((job) => job.idempotencyKey);
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(keys.length);
  await stub.stop();
});

interface Run {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The last line of stdout, parsed. */
  result: Record<string, unknown>;
}

async function runExample(
  bin: string,
  file: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<Run> {
  const child = Bun.spawn([bin, `${DIR}/${file}`, ...args], {
    cwd: DIR,
    env: {
      PATH: process.env.PATH ?? "",
      VARG_API_KEY: "varg_test_stub",
      VARG_BASE_URL: stub.url,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const lastLine = stdout.trim().split("\n").pop() ?? "";
  let result: Record<string, unknown> = {};
  try {
    result = JSON.parse(lastLine);
  } catch {}
  return { exitCode, stdout, stderr, result };
}

const posts = (path: string) =>
  stub.requests.filter((r) => r.method === "POST" && r.path === path);
const jobsOf = (tool: string) => stub.jobs.filter((job) => job.tool === tool);

for (const { name, bin } of RUNTIMES) {
  describe.skipIf(!bin)(`examples on ${name}`, () => {
    const run = (file: string, args?: string[], env?: Record<string, string>) =>
      runExample(bin as string, file, args, env);

    test("01 generates one image and prints its URL and cost", async () => {
      serve();
      const { exitCode, result, stderr } = await run("01-generate-image.mjs");
      expect(stderr).not.toContain("error:");
      expect(exitCode).toBe(0);
      expect(stub.jobs).toHaveLength(1);
      const [image] = stub.jobs;
      expect(image?.body).toMatchObject({
        model: "nano_banana_3",
        aspect_ratio: "16:9",
      });
      expect(result).toEqual({
        url: image?.outputUrl,
        job_id: image?.id,
        cost_usd: 0.05,
      });
      expect(stub.chargedCents()).toBe(5);
    }, 20_000);

    test("02 generates one video, waits, and prints its URL", async () => {
      serve();
      const { exitCode, result } = await run("02-generate-video.mjs", [
        "a paper boat on a pond",
      ]);
      expect(exitCode).toBe(0);
      expect(stub.jobs).toHaveLength(1);
      const [video] = stub.jobs;
      expect(video?.body).toEqual({
        model: "grok_imagine_1_5_lite",
        prompt: "a paper boat on a pond",
        duration: 5,
        aspect_ratio: "16:9",
        resolution: "480p",
      });
      expect(result).toEqual({
        url: video?.outputUrl,
        job_id: video?.id,
        cost_usd: 0.15,
      });
      // One held read, not a polling loop.
      expect(stub.reads(video?.id ?? "")).toHaveLength(1);
    }, 20_000);

    for (const honourWait of [true, false]) {
      const mode = honourWait
        ? "an API that holds ?wait="
        : "an API that ignores ?wait=";
      test(`03 generates a video and trims it through POST /ffmpeg, on ${mode}`, async () => {
        serve({ honourWait });
        const { exitCode, result } = await run(
          "03-generate-and-trim-video.mjs",
        );
        expect(exitCode).toBe(0);
        expect(stub.jobs.map((job) => job.tool)).toEqual(["video", "ffmpeg"]);
        const [video, trim] = stub.jobs;
        // The trim reads the video job's output, by URL: nothing is downloaded.
        expect(trim?.body).toEqual({
          model: "trim",
          url: video?.outputUrl,
          start: 0,
          end: 3,
        });
        expect(result).toEqual({
          url: trim?.outputUrl,
          source_url: video?.outputUrl,
          job_id: trim?.id,
          video_job_id: video?.id,
          cost_usd: 0.2,
        });
        expect(stub.chargedCents()).toBe(20);
        for (const job of stub.jobs) {
          const reads = stub.reads(job.id);
          expect(reads.every((r) => r.wait === "30")).toBe(true);
          expect(reads.length).toBeLessThanOrEqual(honourWait ? 1 : 2);
        }
      }, 30_000);
    }

    test("04 generates video and music in parallel and joins them with one ffmpeg command", async () => {
      serve();
      const { exitCode, result } = await run(
        "04-generate-video-with-music.mjs",
      );
      expect(exitCode).toBe(0);
      expect(stub.jobs).toHaveLength(3);
      const [video] = jobsOf("video");
      const [music] = jobsOf("music");
      const [final] = jobsOf("ffmpeg");
      expect(music?.body).toMatchObject({
        model: "eleven_music_v2_5",
        duration: 10,
      });
      // In parallel: the music was started before the video finished.
      expect(music?.startedAt).toBeLessThan(
        (video?.startedAt ?? 0) + (video?.durationMs ?? 0),
      );
      expect(final?.body).toEqual({
        model: "ffmpeg",
        command:
          "-i {{in_1}} -i {{in_2}} -map 0:v -map 1:a -c:v copy -c:a aac -shortest {{out_1}}",
        input_files: { in_1: video?.outputUrl, in_2: music?.outputUrl },
        output_files: { out_1: "with_music.mp4" },
      });
      expect(result).toEqual({
        url: final?.outputUrl,
        video_url: video?.outputUrl,
        music_url: music?.outputUrl,
        job_id: final?.id,
        cost_usd: 0.23,
      });
      expect(stub.chargedCents()).toBe(23);
    }, 20_000);

    test("05 prices a plan in one call and starts nothing", async () => {
      serve();
      const { exitCode, result } = await run("05-estimate-cost.mjs");
      expect(exitCode).toBe(0);
      expect(result).toMatchObject({
        total_credits: 28,
        total_usd: 0.28,
        available_credits: 10_000,
        fits: true,
      });
      expect((result.items as unknown[]).length).toBe(4);
      expect(posts("/v2/estimate")).toHaveLength(1);
      expect(stub.jobs).toHaveLength(0);
      expect(
        stub.requests.every(
          (r) => r.path === "/v2/estimate" || r.path === "/v2/billing/balance",
        ),
      ).toBe(true);
    }, 20_000);

    test("05 says when the balance does not cover the plan", async () => {
      serve({ balanceCents: 20 });
      const { exitCode, result } = await run("05-estimate-cost.mjs");
      expect(exitCode).toBe(0);
      expect(result).toMatchObject({
        total_credits: 28,
        available_credits: 20,
        fits: false,
      });
      expect(stub.jobs).toHaveLength(0);
    }, 20_000);

    test("06 retries a failed job in place: same job id, no second create, one charge", async () => {
      serve({ failFirstVideo: ["provider_error"], delays: { video: 300 } });
      const { exitCode, result } = await run("06-recover-from-failure.mjs");
      expect(exitCode).toBe(0);
      expect(posts("/v2/video")).toHaveLength(1);
      expect(stub.jobs).toHaveLength(1);
      const [job] = stub.jobs;
      expect(posts(`/v2/jobs/${job?.id}/retry`)).toHaveLength(1);
      expect(result).toEqual({
        url: job?.outputUrl,
        job_id: job?.id,
        cost_usd: 0.15,
        retries: 1,
      });
      expect(stub.chargedCents()).toBe(15);
    }, 20_000);

    test("06 gives up after two retries and nothing is charged", async () => {
      serve({
        failFirstVideo: ["provider_error", "timeout", "provider_error"],
        delays: { video: 200 },
      });
      const { exitCode, stdout, stderr } = await run(
        "06-recover-from-failure.mjs",
      );
      expect(exitCode).toBe(1);
      expect(stdout.trim()).toBe("");
      expect(stderr).toContain("still fails after 2 retries");
      expect(stub.jobs).toHaveLength(1);
      expect(posts(`/v2/jobs/${stub.jobs[0]?.id}/retry`)).toHaveLength(2);
      expect(stub.chargedCents()).toBe(0);
    }, 20_000);

    test("06 does not retry a content-policy failure", async () => {
      serve({ failFirstVideo: ["content_policy"], delays: { video: 300 } });
      const { exitCode, stdout, stderr } = await run(
        "06-recover-from-failure.mjs",
      );
      expect(exitCode).toBe(1);
      expect(stdout.trim()).toBe("");
      const reason = stderr.trim().split("\n").pop() ?? "";
      expect(reason).toStartWith("error: ");
      expect(reason).toContain("content_policy");
      expect(reason).toContain("new Idempotency-Key");
      expect(
        stub.requests.filter((r) => r.path.endsWith("/retry")),
      ).toHaveLength(0);
      expect(posts("/v2/video")).toHaveLength(1);
      expect(stub.chargedCents()).toBe(0);
    }, 20_000);

    test("06 on HTTP 402 prints what is needed and the top-up link, and starts nothing", async () => {
      serve({ balanceCents: 3 });
      const { exitCode, stdout, stderr } = await run(
        "06-recover-from-failure.mjs",
      );
      expect(exitCode).toBe(1);
      expect(stdout.trim()).toBe("");
      expect(stderr).toContain("needs 15, available 3");
      expect(stderr).toContain("https://varg.ai/dashboard?topup=1");
      expect(stderr).toContain("insufficient_balance");
      expect(stub.jobs).toHaveLength(0);
      expect(stub.refused).toHaveLength(1);
      expect(posts("/v2/video")).toHaveLength(1);
    }, 20_000);

    test("06 resends a create that got no answer with the same Idempotency-Key: one job", async () => {
      serve({ dropFirstCreate: true, delays: { video: 300 } });
      const { exitCode, result } = await run("06-recover-from-failure.mjs");
      expect(exitCode).toBe(0);
      const creates = posts("/v2/video");
      expect(creates.map((r) => r.status)).toEqual([0, 200]); // dropped, then a replay
      expect(creates[0]?.idempotencyKey).toBeTruthy();
      expect(creates[1]?.idempotencyKey).toBe(
        creates[0]?.idempotencyKey as string,
      );
      expect(stub.jobs).toHaveLength(1);
      expect(result).toMatchObject({
        job_id: stub.jobs[0]?.id,
        cost_usd: 0.15,
        retries: 0,
      });
      expect(stub.chargedCents()).toBe(15);
    }, 20_000);

    test("06 run again with the key it printed picks up the same job", async () => {
      serve({ delays: { video: 300 } });
      const key = "order-1042-hero-shot";
      const first = await run("06-recover-from-failure.mjs", [
        "a paper boat",
        key,
      ]);
      const second = await run("06-recover-from-failure.mjs", [
        "a paper boat",
        key,
      ]);
      expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
      expect(second.result).toEqual(first.result);
      expect(posts("/v2/video").map((r) => r.status)).toEqual([202, 200]);
      expect(stub.jobs).toHaveLength(1);
      expect(stub.chargedCents()).toBe(15);
    }, 20_000);

    test("an example without VARG_API_KEY says where to get one", async () => {
      serve();
      const { exitCode, stdout, stderr } = await run(
        "01-generate-image.mjs",
        [],
        { VARG_API_KEY: "" },
      );
      expect(exitCode).toBe(1);
      expect(stdout.trim()).toBe("");
      expect(stderr).toContain("VARG_API_KEY is not set");
      expect(stderr).toContain("https://varg.ai/dashboard/api");
      expect(stub.requests).toHaveLength(0);
    }, 20_000);
  });
}

describe("07, the vargai SDK example, on bun", () => {
  const run = (args: string[], env?: Record<string, string>) =>
    runExample(process.execPath, "07-sdk-generate-image.mjs", args, env);

  test("generates one image through vargai/ai and saves the file", async () => {
    serve({ serveOutputs: true, delays: { image: 50 } });
    const dir = await mkdtemp(join(tmpdir(), "varg-example-07-"));
    try {
      const file = join(dir, "fox.png");
      const { exitCode, result, stderr } = await run(["a red fox", file]);
      expect(stderr).not.toContain("error:");
      expect(exitCode).toBe(0);
      expect(stub.jobs).toHaveLength(1);
      expect(stub.jobs[0]?.body).toEqual({
        model: "nano_banana_3",
        prompt: "a red fox",
        aspect_ratio: "16:9",
      });
      expect(result).toEqual({
        file,
        bytes: STUB_PNG.length,
        media_type: "image/png",
      });
      expect([...(await readFile(file))]).toEqual([...STUB_PNG]);
      expect(stub.chargedCents()).toBe(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("without VARG_API_KEY it says where to get one and calls nothing", async () => {
    serve();
    const { exitCode, stdout, stderr } = await run([], { VARG_API_KEY: "" });
    expect(exitCode).toBe(1);
    expect(stdout.trim()).toBe("");
    expect(stderr).toContain("VARG_API_KEY is not set");
    expect(stub.requests).toHaveLength(0);
  }, 20_000);

  test("an API refusal is one error line and exit code 1", async () => {
    serve({ balanceCents: 1 });
    const { exitCode, stdout, stderr } = await run(["a red fox", "x.png"]);
    expect(exitCode).toBe(1);
    expect(stdout.trim()).toBe("");
    expect(stderr.trim().split("\n").at(-1)).toStartWith("error: ");
    expect(stub.jobs).toHaveLength(0);
  }, 20_000);
});

describe("varg.mjs", () => {
  const VIDEO = {
    model: "grok_imagine_1_5_lite",
    prompt: "waves",
    duration: 5,
    resolution: "480p",
  };
  const quiet = () => spyOn(console, "error").mockImplementation(() => {});
  const client = (options: StubOptions = {}) => {
    serve(options);
    process.env.VARG_BASE_URL = stub.url;
    process.env.VARG_API_KEY = "varg_test_stub";
    return quiet();
  };
  const rejection = async (promise: Promise<unknown>): Promise<VargError> => {
    try {
      await promise;
    } catch (err) {
      return err as VargError;
    }
    throw new Error("expected the call to throw");
  };

  test("waitForJob does not hammer an API that ignores ?wait=", async () => {
    client({ honourWait: false, delays: { video: 5000 } });
    const { id } = await createJob("/video", VIDEO);
    const job = await waitForJob(id);
    expect(job.status).toBe("completed");
    const reads = stub.reads(id);
    // 5 seconds of work, one read every 3 seconds: at 0, 3 and 6 s.
    expect(reads.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < reads.length; i++) {
      expect(
        (reads[i]?.at ?? 0) - (reads[i - 1]?.at ?? 0),
      ).toBeGreaterThanOrEqual(2900);
    }
  }, 20_000);

  test("waitForJob holds one read on an API that honours ?wait=", async () => {
    client({ delays: { video: 1500 } });
    const { id } = await createJob("/video", VIDEO);
    const job = await waitForJob(id);
    expect(job.status).toBe("completed");
    expect(stub.reads(id)).toHaveLength(1);
  }, 20_000);

  test("waitForJob survives a 502 on a read: the job is not failed", async () => {
    client({ failJobReads: 1, delays: { video: 200 } });
    const { id } = await createJob("/video", VIDEO);
    const job = await waitForJob(id);
    expect(job.status).toBe("completed");
    expect(stub.reads(id).map((r) => r.status)).toEqual([502, 200]);
    expect(stub.jobs).toHaveLength(1);
  }, 20_000);

  test("waitForJob times out with the job id and says not to submit again", async () => {
    client({ neverFinish: true });
    const { id } = await createJob("/video", VIDEO);
    const err = await rejection(waitForJob(id, { timeoutMs: 2000 }));
    expect(err).toBeInstanceOf(VargError);
    expect(err.code).toBe("wait_timeout");
    expect(err.jobId).toBe(id);
    expect(err.message).toContain(id);
    expect(err.message).toContain("do not submit");
    expect(stub.jobs).toHaveLength(1);
  }, 20_000);

  test("waitForJob throws at once on an unknown job id", async () => {
    client();
    const err = await rejection(waitForJob("job_missing"));
    expect(err.status).toBe(404);
    expect(err.code).toBe("job_not_found");
    expect(stub.requests).toHaveLength(1);
  });

  test("createJob sends an Idempotency-Key, and the same key returns the same job", async () => {
    client();
    const first = await createJob(
      "/image",
      { model: "nano_banana_3", prompt: "a fox" },
      { idempotencyKey: "fox-1" },
    );
    const again = await createJob(
      "/image",
      { model: "nano_banana_3", prompt: "a fox" },
      { idempotencyKey: "fox-1" },
    );
    const other = await createJob("/image", {
      model: "nano_banana_3",
      prompt: "a hare",
    });
    expect(again.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
    expect(stub.requests.map((r) => r.status)).toEqual([202, 200, 202]);
    expect(stub.requests[2]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(stub.jobs).toHaveLength(2);
  });

  test("the old ffmpeg model names are refused with model_not_found", async () => {
    client();
    const body = { url: "https://example.com/video.mp4", start: 0, end: 3 };
    for (const model of [
      "rendi_ffmpeg_trim",
      "rendi_ffmpeg",
      "rendi_ffmpeg_resize",
      "rendi_ffmpeg_slice",
    ]) {
      const err = await rejection(createJob("/ffmpeg", { ...body, model }));
      expect(err.status).toBe(404);
      expect(err.code).toBe("model_not_found");
      expect(err.message).toContain(model);
    }
    const err = await rejection(
      createJob("/ffmpeg", { ...body, model: "rendi_ffmpeg_trim" }),
    );
    expect((err.details as { did_you_mean: string[] }).did_you_mean).toEqual([
      "trim",
    ]);
    expect(stub.jobs).toHaveLength(0);
  });

  test("wrong ffmpeg bodies are refused before a job starts", async () => {
    client();
    const url = "https://example.com/video.mp4";
    const command = "-i {{in_1}} -i {{in_2}} -shortest {{out_1}}";
    const wrong = [
      { model: "trim", video_url: url, start: 0, end: 3 }, // `url`, not `video_url`
      { model: "trim", url, end: 3 }, // no `start`
      { model: "trim", url: "/tmp/video.mp4", start: 0, end: 3 }, // not a public URL
      { model: "ffmpeg", command }, // no input_files / output_files
      {
        model: "ffmpeg",
        command,
        input_files: { in_1: url },
        output_files: { out_1: "out.mp4" },
      }, // {{in_2}} unmapped
      { model: "ffmpeg", command, input_files: { in_1: url, in_2: url } }, // no output_files
    ];
    for (const body of wrong) {
      const err = await rejection(createJob("/ffmpeg", body));
      expect(err.status).toBe(422);
      expect(err.code).toBe("invalid_input");
    }
    expect(stub.jobs).toHaveLength(0);
  });

  test("a cut that starts after the end of the clip fails, and nothing is charged for it", async () => {
    client({ delays: { video: 100, ffmpeg: 100 } });
    const video = await waitForJob((await createJob("/video", VIDEO)).id);
    const source = video.output.outputs[0].url;
    const cut = await createJob("/ffmpeg", {
      model: "trim",
      url: source,
      start: 5,
      end: 15,
    });
    const failed = await waitForJob(cut.id);
    expect(failed.status).toBe("failed");
    expect(failed.actual_cost_cents).toBe(0);
    expect(stub.chargedCents()).toBe(15);
  }, 20_000);

  test("a single estimate that cannot be priced throws the flat error body's code", async () => {
    client();
    const priced = await api("POST", "/estimate", { tool: "video", ...VIDEO });
    expect(priced).toMatchObject({
      valid: true,
      pricing: { user_price_cents: 15, user_price_usd: 0.15 },
    });
    const err = await rejection(
      api("POST", "/estimate", {
        tool: "video",
        ...VIDEO,
        model: "no_such_model",
      }),
    );
    expect(err.status).toBe(404);
    expect(err.code).toBe("model_not_found");
  });

  test("a wrong API key is thrown, not retried", async () => {
    client();
    process.env.VARG_API_KEY = " ";
    const err = await rejection(
      createJob("/image", { model: "nano_banana_3", prompt: "a fox" }),
    );
    expect(err.status).toBe(401);
    expect(stub.requests).toHaveLength(1);
  });
});
