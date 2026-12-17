/**
 * 06: recover from a failed job without paying twice.
 *
 * Run:    VARG_API_KEY=<key> node examples/api/06-recover-from-failure.mjs "waves at dusk" [idempotency-key]
 * Calls:  POST /v2/video, GET /v2/jobs/{id}?wait=30, and POST /v2/jobs/{id}/retry when a failure is worth retrying.
 * Cost:   about $0.15 (grok_imagine_1_5_lite, 5 s, 480p). A failed job costs nothing, and so does a refused one.
 * Time:   30 to 40 seconds, longer when it retries.
 * Prints: one line of JSON on stdout: {"url", "job_id", "cost_usd", "retries"}.
 *         On a failure it cannot recover from: one line on stderr and exit code 1.
 *
 * Three rules keep this from charging twice:
 *   1. A request that got no answer is resent with the SAME Idempotency-Key (createJob does it).
 *      Run this script again with the key it printed and it picks up the same job.
 *   2. A failed job is retried in place with POST /jobs/{id}/retry. Same job id, no new create.
 *   3. A wait that times out does not mean the job failed. Read the job again; never resubmit it.
 */
import { randomUUID } from "node:crypto";
import {
  api,
  costUsd,
  createJob,
  fail,
  log,
  outputUrl,
  waitForJob,
} from "./varg.mjs";

/** attempts[].reason_code values where the same request can succeed on a second try. */
const WORTH_RETRYING = new Set([
  "provider_error",
  "timeout",
  "rate_limit",
  "quota",
  "model_unavailable",
  "expired",
]);
// Not worth retrying unchanged: content_policy, content_privacy, prompt_too_long.
const MAX_RETRIES = 2;

const prompt =
  process.argv[2] ?? "waves rolling onto a beach at dusk, slow dolly in";
const idempotencyKey = process.argv[3] ?? randomUUID();
log(
  `Idempotency-Key: ${idempotencyKey} (pass it as the second argument to resume this exact request)`,
);

try {
  const created = await createJob(
    "/video",
    {
      model: "grok_imagine_1_5_lite",
      prompt,
      duration: 5,
      aspect_ratio: "16:9",
      resolution: "480p",
    },
    { idempotencyKey },
  );
  let job = await waitForJob(created.id);

  let retries = 0;
  while (job.status === "failed") {
    const reason = job.attempts?.at(-1)?.reason_code ?? "unknown";
    if (!WORTH_RETRYING.has(reason)) {
      throw new Error(
        `job ${job.id} failed (${reason}): ${job.error}. The same request would fail again: change the prompt and create a new job with a new Idempotency-Key. Nothing was charged.`,
      );
    }
    if (retries === MAX_RETRIES) {
      throw new Error(
        `job ${job.id} still fails after ${MAX_RETRIES} retries (${reason}): ${job.error}. Nothing was charged. Try again later or use another model.`,
      );
    }
    retries += 1;
    log(
      `${job.id} failed (${reason}); retry ${retries} of ${MAX_RETRIES} under the same job id`,
    );
    await api("POST", `/jobs/${job.id}/retry`);
    job = await waitForJob(job.id);
  }
  if (job.status !== "completed") {
    throw new Error(`job ${job.id} is ${job.status}`);
  }

  console.log(
    JSON.stringify({
      url: outputUrl(job),
      job_id: job.id,
      cost_usd: costUsd(job),
      retries,
    }),
  );
} catch (err) {
  if (err.code === "insufficient_balance") {
    // HTTP 402: the job was not started and nothing was charged.
    // `details.alternatives` lists lower-cost models the balance does cover.
    const { needed_cents, available_cents, top_up_url, alternatives } =
      err.details ?? {};
    log(
      `not enough credits: needs ${needed_cents}, available ${available_cents}. Top up: ${top_up_url}`,
    );
    for (const alt of alternatives ?? []) {
      log(`  fits the balance: ${alt.model} (${alt.credits} credits)`);
    }
  }
  fail(err);
}
