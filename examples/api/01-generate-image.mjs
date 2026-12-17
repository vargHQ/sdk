/**
 * 01: generate an image and print its URL.
 *
 * Run:    VARG_API_KEY=<key> node examples/api/01-generate-image.mjs "a red fox in the snow"
 *         (Bun works too: bun examples/api/01-generate-image.mjs)
 * Calls:  POST /v2/image, then GET /v2/jobs/{id}?wait=30 until the job is final.
 * Cost:   about $0.05 (5 credits) with nano_banana_3 at 1K.
 * Time:   15 to 25 seconds.
 * Prints: one line of JSON on stdout: {"url", "job_id", "cost_usd"}. Progress goes to stderr.
 */
import { costUsd, fail, outputUrl, run } from "./varg.mjs";

const prompt =
  process.argv[2] ?? "a red fox in the snow, golden hour, 35mm photo";

try {
  const job = await run("/image", {
    model: "nano_banana_3", // the default image model
    prompt,
    aspect_ratio: "16:9",
  });
  console.log(
    JSON.stringify({
      url: outputUrl(job),
      job_id: job.id,
      cost_usd: costUsd(job),
    }),
  );
} catch (err) {
  fail(err);
}
