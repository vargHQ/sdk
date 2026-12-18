# varg API examples: plain Node.js

Six small scripts that call the varg REST API (`https://api.varg.ai/v2`) with nothing but `fetch`. They run unchanged on Node.js 18+ and on Bun, need no `npm install`, and are tested on both ([`examples.test.ts`](examples.test.ts)).

```bash
git clone https://github.com/vargHQ/sdk && cd sdk
export VARG_API_KEY=<your key>     # create one at https://varg.ai/dashboard/api
node examples/api/03-generate-and-trim-video.mjs "waves at dusk"
```

Every script prints progress on stderr and one line of JSON on stdout, for example `{"url":"https://…/trimmed.mp4","job_id":"job_…","cost_usd":0.2}`. On failure it prints one `error: …` line on stderr and exits with code 1.

| Task | File | Endpoints | Cost and time |
|---|---|---|---|
| Generate an image | [`01-generate-image.mjs`](01-generate-image.mjs) | `POST /image` | about $0.05, 15-25 s |
| Generate a video and get its URL | [`02-generate-video.mjs`](02-generate-video.mjs) | `POST /video` | about $0.10, 30-40 s |
| Generate a video and trim it | [`03-generate-and-trim-video.mjs`](03-generate-and-trim-video.mjs) | `POST /video`, `POST /ffmpeg` (`model: "trim"`) | about $0.15, 1 min |
| Generate a video and add music | [`04-generate-video-with-music.mjs`](04-generate-video-with-music.mjs) | `POST /video` + `POST /music` in parallel, `POST /ffmpeg` (`model: "ffmpeg"`) | about $0.18, 1 min |
| Estimate costs before generating | [`05-estimate-cost.mjs`](05-estimate-cost.mjs) | `POST /estimate`, `GET /billing/balance` | free, 1-2 s |
| Recover from a failed job | [`06-recover-from-failure.mjs`](06-recover-from-failure.mjs) | `POST /video`, `POST /jobs/{id}/retry` | about $0.10, 30-40 s |

A seventh script uses the `vargai` npm package instead of `fetch`:

| Task | File | Needs | Cost and time |
|---|---|---|---|
| Generate an image with the SDK and save it | [`07-sdk-generate-image.mjs`](07-sdk-generate-image.mjs) | `npm install vargai ai`, Node.js 20+ or Bun, a `vargai` release after `0.4.0-alpha125` | about $0.05, 15-25 s |

It prints `{"file":"image.png","bytes":…,"media_type":"image/png"}`. On Node.js, `vargai`, `vargai/ai`, `vargai/core`, `vargai/providers`, `vargai/definitions`, `vargai/file` and `vargai/editly` load as ES modules; `vargai/react`, `vargai/studio` and the JSX runtimes need Bun and say so when imported.

The six REST scripts wait with `GET /jobs/{id}?wait=30` through [`varg.mjs`](varg.mjs), a helper of about 180 lines to copy next to your own script: `run(path, body)` creates a job, waits for it and returns it completed; `createJob`, `waitForJob`, `api`, `outputUrl`, `costUsd` and `VargError` are the pieces.

The examples use the cheapest video model with sound, `grok_imagine_1_5_lite` at 480p. Swap in `seedance_2_5` for the high-quality default: it takes 3 to 6 minutes for 5 seconds and the same code waits for it. Prices are typical; `05-estimate-cost.mjs` gives the exact price of any request for free. An identical request made twice returns the first result from the cache and costs nothing.

## The API in one screen

Base URL `https://api.varg.ai/v2`. Every request carries `Authorization: Bearer $VARG_API_KEY`. Bodies are JSON.

**Create a job.** Each call answers `202` with a job (`id`, `status`, `estimated_duration_ms`, `estimated_cost_cents`).

| Request | Body |
|---|---|
| `POST /image` | `{ "model": "nano_banana_3", "prompt": "…", "aspect_ratio": "16:9" }` |
| `POST /video` | `{ "model": "grok_imagine_1_5_lite", "prompt": "…", "duration": 5, "aspect_ratio": "16:9", "resolution": "480p" }` |
| `POST /music` | `{ "model": "eleven_music_v2_5", "prompt": "…", "duration": 10 }` |
| `POST /ffmpeg` | one of the four bodies below |

**The ffmpeg tool** runs on varg from public http(s) URLs, usually the `output.outputs[0].url` of an earlier job. No local ffmpeg and no download. Each run costs 5 credits ($0.05). The `model` picks the body:

| `model` | Body |
|---|---|
| `trim` | `{ "model": "trim", "url": "<video url>", "start": 0, "end": 3 }` (`duration` works in place of `end`; `"precise": true` re-encodes for a frame-exact cut) |
| `resize` | `{ "model": "resize", "url": "<video url>", "width": 720, "height": 1280, "fit": "cover" }` |
| `slice` | `{ "model": "slice", "video_url": "<video url>" }` |
| `ffmpeg` | any command: `{ "model": "ffmpeg", "command": "-i {{in_1}} -i {{in_2}} -map 0:v -map 1:a -c:v copy -c:a aac -shortest {{out_1}}", "input_files": { "in_1": "<video url>", "in_2": "<audio url>" }, "output_files": { "out_1": "with_music.mp4" } }` |

The model ids are exactly `ffmpeg`, `trim`, `resize` and `slice`. Older pages spell them `rendi_ffmpeg`, `rendi_ffmpeg_trim` and so on; use the short ids.

**Do not pay twice.** Send `Idempotency-Key: <a unique string per request>` on every create. The same key returns the same job (`200`) instead of starting and charging a second one. Without it, two identical requests sent while the first is still running start two paid jobs. When a create gets no answer (a network error, a timeout), send it again with the same key.

**Wait for a job.** `GET /jobs/{id}?wait=30` holds the request until the job is final or the 30 seconds are up (`wait` takes 1 to 50), then answers with the job. Call it in a loop until `status` is final. If an answer comes back in under 2 seconds and the job is still running, pause 3 seconds before the next read. A wait that times out does not mean the job failed: keep the job id and read it again. Never resubmit a job because a read failed or timed out.

**Read the result.** A job looks like `{ "id", "status", "stage", "error", "output": { "outputs": [ { "url", "media_type" } ] }, "actual_cost_cents", "attempts": [ { "n", "status", "reason", "reason_code" } ] }`. `status` is `queued`, `running`, `awaiting_confirmation`, `completed`, `failed` or `cancelled`; the last three are final. The file is at `output.outputs[0].url`. `actual_cost_cents` is what was charged: 1 credit = 1 cent, and a failed or cached job costs 0.

**Price first.** `POST /estimate` with `{ "items": [ { "tool": "video", "model": "…", "params": { … } }, … ] }` answers `{ "items": [ { "capability", "model", "credits", "usd" } ], "total_credits", "total_usd" }`. An item with `"valid": false` could not be priced; it is not free. `GET /billing/balance` answers `{ "available", "total_balance", "reserved" }` in credits. Both are free.

**Errors** are `{ "error": { "code", "message", "details" } }`:

| Status | `code` | What to do |
|---|---|---|
| 400, 422 | `invalid_request`, `invalid_input`, `content_rejected` | Fix the body; the message names the field. |
| 401 | `unauthorized` | Check `VARG_API_KEY`. |
| 402 | `insufficient_balance` | Nothing was started or charged. `details` has `needed_cents`, `available_cents`, `top_up_url` and `alternatives` (lower-cost models that fit). Give the person the link. |
| 404 | `model_not_found` | `details.did_you_mean` lists close ids. |
| 429 | `rate_limited` | Wait for `Retry-After` seconds, then send again with the same `Idempotency-Key`. |
| 503 | `model_unavailable` | Same as 429, or use another model. |

**When a job fails,** nothing was charged for it. `attempts[].reason_code` says why. `provider_error`, `timeout`, `rate_limit`, `quota`, `model_unavailable` and `expired` are worth one or two retries with `POST /jobs/{id}/retry`, which re-runs the job under the same id. `content_policy`, `content_privacy` and `prompt_too_long` fail again unchanged: change the prompt and create a new job with a new `Idempotency-Key`. Never call `/retry` on a completed job.

The full reference is at [docs.varg.ai/api](https://docs.varg.ai/api) (OpenAPI: `https://api.varg.ai/v2/openapi.json`), the same recipes with curl at [docs.varg.ai/api/recipes](https://docs.varg.ai/api/recipes), and every model with its price at [varg.ai/models](https://varg.ai/models).

## MCP instead of REST

An agent that speaks MCP can skip REST: connect `https://mcp.varg.ai/mcp` (OAuth sign-in, no key).
There `generate_video` waits for its result, and `edit_video` trims a clip or adds audio to it in one call.

## Run the tests

```bash
bun test examples/api
```

The tests start an offline stand-in for the API on `127.0.0.1` ([`stub-api.ts`](stub-api.ts)) and run every example against it under Bun and Node.js. They call nothing outside your machine and cost nothing.

`07` runs there under Bun. Its Node.js run needs the built package, so it is part of the smoke test, which packs `vargai`, installs the tarball into an empty folder and runs the example against a stand-in API:

```bash
node scripts/smoke-node.mjs
```
