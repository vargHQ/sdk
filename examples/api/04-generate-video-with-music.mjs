/**
 * 04: generate a video and a music track at the same time, then put the music on the video.
 *
 * Run:    VARG_API_KEY=<key> node examples/api/04-generate-video-with-music.mjs "waves at dusk" "calm ambient piano"
 * Calls:  POST /v2/video and POST /v2/music in parallel, then POST /v2/ffmpeg
 *         with model "ffmpeg" (any ffmpeg command, run on varg from URLs).
 * Cost:   about $0.18: $0.10 video (grok_imagine_1_5_lite, 480p) + $0.03 music (10 s) + $0.05 ffmpeg.
 * Time:   about 1 minute.
 * Prints: one line of JSON on stdout: {"url", "video_url", "music_url", "job_id", "cost_usd"}.
 */
import { costUsd, fail, outputUrl, run } from "./varg.mjs";

const videoPrompt =
  process.argv[2] ?? "waves rolling onto a beach at dusk, slow dolly in";
const musicPrompt =
  process.argv[3] ?? "calm ambient piano, warm pads, instrumental, no vocals";

try {
  const [video, music] = await Promise.all([
    run("/video", {
      model: "grok_imagine_1_5_lite", // cheap and fast; "seedance_2_5" for quality
      prompt: videoPrompt,
      duration: 5,
      aspect_ratio: "16:9",
      resolution: "480p",
    }),
    // Always set `duration` on music, or the model picks its own length.
    run("/music", {
      model: "eleven_music_v2_5",
      prompt: musicPrompt,
      duration: 10,
    }),
  ]);

  // {{in_1}}, {{in_2}} and {{out_1}} are placeholders: every one used in
  // `command` needs a key in `input_files` or `output_files`.
  // -map 0:v -map 1:a takes the picture from the video and the sound from the
  // music (it replaces the clip's own sound); -shortest ends with the video.
  const final = await run("/ffmpeg", {
    model: "ffmpeg",
    command:
      "-i {{in_1}} -i {{in_2}} -map 0:v -map 1:a -c:v copy -c:a aac -shortest {{out_1}}",
    input_files: { in_1: outputUrl(video), in_2: outputUrl(music) },
    output_files: { out_1: "with_music.mp4" },
  });

  console.log(
    JSON.stringify({
      url: outputUrl(final),
      video_url: outputUrl(video),
      music_url: outputUrl(music),
      job_id: final.id,
      cost_usd: costUsd(video, music, final),
    }),
  );
} catch (err) {
  fail(err);
}
