/**
 * 05: price a whole plan before spending anything, and check that the balance covers it.
 *
 * Run:    VARG_API_KEY=<key> node examples/api/05-estimate-cost.mjs
 * Calls:  POST /v2/estimate (batch form) and GET /v2/billing/balance. Both are
 *         free and start nothing. A single request is priced by sending its
 *         create body plus "tool": {"tool": "video", "model": ..., "duration": 5}.
 * Cost:   $0.
 * Time:   1 to 2 seconds.
 * Prints: one line of JSON on stdout: {"total_usd", "total_credits",
 *         "available_credits", "fits", "items"}. 1 credit = $0.01.
 */
import { api, fail, log } from "./varg.mjs";

// The plan of example 04 plus a trim. Each item is the body of the create
// request, split into `tool`, `model` and `params`. Inputs that do not exist
// yet (the video to trim) are priced with a placeholder URL.
const plan = [
  {
    tool: "video",
    model: "grok_imagine_1_5_lite",
    params: { prompt: "waves at dusk", duration: 5, resolution: "480p" },
  },
  {
    tool: "music",
    model: "eleven_music_v2_5",
    params: { prompt: "calm ambient piano", duration: 10 },
  },
  {
    tool: "ffmpeg",
    model: "trim",
    params: { url: "https://example.com/video.mp4", start: 0, end: 3 },
  },
  {
    tool: "ffmpeg",
    model: "ffmpeg",
    params: {
      command:
        "-i {{in_1}} -i {{in_2}} -map 0:v -map 1:a -c:v copy -c:a aac -shortest {{out_1}}",
      input_files: {
        in_1: "https://example.com/video.mp4",
        in_2: "https://example.com/music.mp3",
      },
      output_files: { out_1: "with_music.mp4" },
    },
  },
];

try {
  const [estimate, balance] = await Promise.all([
    api("POST", "/estimate", { items: plan }),
    api("GET", "/billing/balance"),
  ]);

  // An item the API cannot price comes back with valid: false and 0 credits.
  // Do not read that as "free": stop and fix the item.
  const invalid = estimate.items.filter((item) => item.valid === false);
  if (invalid.length > 0) {
    const reasons = invalid.map(
      (item) => `${item.model || "(no model)"}: ${item.code} ${item.message}`,
    );
    throw new Error(`the plan cannot be priced: ${reasons.join("; ")}`);
  }

  for (const item of estimate.items) {
    log(
      `${item.capability} ${item.model}: $${item.usd} (${item.credits} credits)`,
    );
  }
  const fits = balance.available >= estimate.total_credits;
  log(
    `total $${estimate.total_usd}, available ${balance.available} credits: ${fits ? "fits" : "top up first"}`,
  );

  console.log(
    JSON.stringify({
      total_usd: estimate.total_usd,
      total_credits: estimate.total_credits,
      available_credits: balance.available,
      fits,
      items: estimate.items.map(({ capability, model, credits, usd }) => ({
        tool: capability,
        model,
        credits,
        usd,
      })),
    }),
  );
} catch (err) {
  fail(err);
}
