/**
 * 03: generate a 5-second video, then trim it to its first 3 seconds.
 *
 * Run:    VARG_API_KEY=<key> node examples/api/03-generate-and-trim-video.mjs "waves at dusk"
 * Calls:  POST /v2/video, then POST /v2/ffmpeg with model "trim". The trim runs
 *         on varg from the video's URL: no local ffmpeg, no download.
 * Cost:   about $0.15: $0.10 for the video (grok_imagine_1_5_lite, 480p) + $0.05 for the trim.
 * Time:   about 1 minute.
 * Prints: one line of JSON on stdout: {"url", "source_url", "job_id", "video_job_id", "cost_usd"}.
 */
import { costUsd, fail, outputUrl, run } from "./varg.mjs";

const prompt =
  process.argv[2] ?? "waves rolling onto a beach at dusk, slow dolly in";

try {
  const video = await run("/video", {
    model: "grok_imagine_1_5_lite", // cheap and fast; "seedance_2_5" for quality
    prompt,
    duration: 5,
    aspect_ratio: "16:9",
    resolution: "480p",
  });

  // The ffmpeg tool has four models: "trim", "resize", "slice" and "ffmpeg"
  // (any command). Trim takes `url`, `start` and `end` (or `duration`), in
  // seconds. Add `precise: true` to re-encode for a frame-exact cut.
  const trimmed = await run("/ffmpeg", {
    model: "trim",
    url: outputUrl(video),
    start: 0,
    end: 3,
  });

  console.log(
    JSON.stringify({
      url: outputUrl(trimmed),
      source_url: outputUrl(video),
      job_id: trimmed.id,
      video_job_id: video.id,
      cost_usd: costUsd(video, trimmed),
    }),
  );
} catch (err) {
  fail(err);
}
