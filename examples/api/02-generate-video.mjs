/**
 * 02: generate a video, wait for it, and print its URL.
 *
 * Run:    VARG_API_KEY=<key> node examples/api/02-generate-video.mjs "waves at dusk"
 * Calls:  POST /v2/video, then GET /v2/jobs/{id}?wait=30 until the job is final.
 * Cost:   about $0.15 (15 credits) for 5 s at 480p with grok_imagine_1_5_lite.
 * Time:   30 to 40 seconds. seedance_2_5, the high-quality default, takes 3 to 6
 *         minutes and costs about $2.10 for 5 s at 720p; the same code waits for it.
 * Prints: one line of JSON on stdout: {"url", "job_id", "cost_usd"}. Progress goes to stderr.
 */
import { costUsd, fail, outputUrl, run } from "./varg.mjs";

const prompt =
  process.argv[2] ?? "waves rolling onto a beach at dusk, slow dolly in";

try {
  const job = await run("/video", {
    model: "grok_imagine_1_5_lite", // cheap and fast; "seedance_2_5" for quality
    prompt,
    duration: 5,
    aspect_ratio: "16:9",
    resolution: "480p",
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
