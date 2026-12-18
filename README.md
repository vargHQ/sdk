<p align="center">
  <h1 align="center">varg — Agentic AI Video Generation SDK</h1>
  <p align="center">One SDK for Kling, Flux, ElevenLabs and more. Built on Vercel AI SDK.</p>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/vargai"><img src="https://img.shields.io/npm/v/vargai.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/vargai"><img src="https://img.shields.io/npm/dm/vargai.svg" alt="npm downloads"></a>
  <a href="https://github.com/vargHQ/sdk/stargazers"><img src="https://img.shields.io/github/stars/vargHQ/sdk" alt="GitHub stars"></a>
  <a href="https://github.com/vargHQ/sdk/blob/main/LICENSE.md"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License"></a>
</p>

<p align="center">
  <a href="https://docs.varg.ai">Docs</a> &middot; <a href="https://varg.ai/dashboard/api">Dashboard</a> &middot; <a href="https://docs.varg.ai/quickstart">Quickstart</a> &middot; <a href="https://varg.ai/models">Models and prices</a> &middot; <a href="https://varg.ai/how-to">How to</a> &middot; <a href="https://discord.gg/varg">Discord</a>
</p>

---

> [!WARNING]
> **JSX/TSX videos are deprecated.** `vargai/react` (`<Render>`, `<Clip>`, `<Video>`…), `vargai/studio` and the JSX runtime still work but get no new features, and `render()` prints a `DeprecationWarning` (code `VARGAI_JSX`). The CLI no longer renders: `vargai render`, `preview`, `frame`, `storyboard`, `studio` and `hello` were removed.
>
> Generate with the [varg API](https://docs.varg.ai) or the varg MCP tools and edit with the ffmpeg tool, from the terminal:
>
> ```bash
> curl -fsSL https://varg.ai/install | sh
> vargai login
> vargai generate_video --prompt "waves at dusk" --duration 5
> vargai get_tool ffmpeg          # the ffmpeg tool's input, for call_tool
> ```
>
> The rest of this README describes the deprecated JSX API, after one section on calling the API directly.

## Use the API from any language (Node.js, Python, curl)

The varg API is plain HTTPS and JSON: `POST` a job, wait for it, read the file's URL. [`examples/api/`](examples/api/) has six runnable scripts with no dependencies. They run on Node.js 18+ (`node file.mjs`) and on Bun, and each is tested against a stand-in API on both. A seventh, [`07-sdk-generate-image.mjs`](examples/api/07-sdk-generate-image.mjs), does the same job through the `vargai` package on Node.js.

| Task | Example | Endpoints |
|---|---|---|
| Generate an image | [`01-generate-image.mjs`](examples/api/01-generate-image.mjs) | `POST /v2/image` |
| Generate a video and get its URL | [`02-generate-video.mjs`](examples/api/02-generate-video.mjs) | `POST /v2/video` |
| Generate a video and trim it | [`03-generate-and-trim-video.mjs`](examples/api/03-generate-and-trim-video.mjs) | `POST /v2/video`, `POST /v2/ffmpeg` (`model: "trim"`) |
| Generate a video and add music | [`04-generate-video-with-music.mjs`](examples/api/04-generate-video-with-music.mjs) | `POST /v2/video`, `POST /v2/music`, `POST /v2/ffmpeg` (`model: "ffmpeg"`) |
| Estimate costs before generating | [`05-estimate-cost.mjs`](examples/api/05-estimate-cost.mjs) | `POST /v2/estimate`, `GET /v2/billing/balance` |
| Recover from a failed job | [`06-recover-from-failure.mjs`](examples/api/06-recover-from-failure.mjs) | `POST /v2/jobs/{id}/retry` |

```bash
VARG_API_KEY=<your key> node examples/api/03-generate-and-trim-video.mjs "waves at dusk"
# {"url":"https://…","source_url":"https://…","job_id":"job_…","video_job_id":"job_…","cost_usd":0.2}
```

Generate a video and trim it, in full (about $0.15; no local ffmpeg, the cut runs on varg from the video's URL):

```js
// trim.mjs: run with VARG_API_KEY=<your key> node trim.mjs
import { randomUUID } from "node:crypto";

const api = (path, init = {}) =>
  fetch(`https://api.varg.ai/v2${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.VARG_API_KEY}`, "Content-Type": "application/json", ...init.headers },
  }).then((res) => res.json());

async function run(path, body) {
  // The same Idempotency-Key never starts (or charges) a second job.
  let job = await api(path, { method: "POST", headers: { "Idempotency-Key": randomUUID() }, body: JSON.stringify(body) });
  while (job.status === "queued" || job.status === "running") {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    job = await api(`/jobs/${job.id}?wait=30`); // held until the job is final, up to 30 s
  }
  if (job.status !== "completed") throw new Error(JSON.stringify(job.error));
  return job.output.outputs[0].url;
}

const video = await run("/video", { model: "grok_imagine_1_5_lite", prompt: "waves at dusk", duration: 5, resolution: "480p" });
const trimmed = await run("/ffmpeg", { model: "trim", url: video, start: 0, end: 3 });
console.log(trimmed);
```

The ffmpeg tool has four models: `trim`, `resize`, `slice` and `ffmpeg` (any command, for example music on a video). [`examples/api/README.md`](examples/api/README.md) lists their bodies, the error codes and how to retry without paying twice; [`varg.mjs`](examples/api/varg.mjs) is the same loop with retries and timeouts. The same recipes with curl are at [docs.varg.ai/api/recipes](https://docs.varg.ai/api/recipes).

### Write a script with the `vargai` package

The same image job through the SDK. `generateImage` sends the request, waits for the job and returns the image bytes; nothing else is needed to get a finished file.

```js
// image.mjs: npm install vargai, then VARG_API_KEY=<your key> node image.mjs
import { writeFile } from "node:fs/promises";
import { createVarg, generateImage } from "vargai/ai";

if (!process.env.VARG_API_KEY) {
  console.error("VARG_API_KEY is not set. Create a key at https://varg.ai/dashboard/api");
  process.exit(1);
}

const varg = createVarg({ apiKey: process.env.VARG_API_KEY });
const { image } = await generateImage({
  model: varg.imageModel("nano_banana_3"),
  prompt: "a cat astronaut floating above the Earth, 35mm photo",
  aspectRatio: "1:1",
});
await writeFile("cat-astronaut.png", image.uint8Array);
console.log("saved cat-astronaut.png");
```

Four things keep such a script running everywhere:

- **Import `generateImage` from `vargai/ai`**, not from `ai`. The package is built with `ai` v6 and re-exports its functions; `npm install ai` on its own installs a newer major version.
- **Name it `.mjs`** (or put `"type": "module"` in `package.json`). The script uses `import` and top-level `await`, and `npm init -y` creates a CommonJS package, where a `.js` or `.ts` file with top-level `await` does not start on Node.js.
- **Write files with `node:fs`**, not `Bun.write`: `node:fs` works on Node.js and on Bun.
- **Leave retries to the SDK.** It sends an `Idempotency-Key` made from the request and resends a create that got no answer, a 429 or a 5xx under that same key, so a retry never starts or charges a second job. It waits for the job with held reads (`GET /v2/jobs/{id}?wait=30`) and tries a failed read or download again.

For the job's URL instead of its bytes, call the REST API as in the example above: the URL is `job.output.outputs[0].url` once `job.status` is `completed`. [`07-sdk-generate-image.mjs`](examples/api/07-sdk-generate-image.mjs) is this script with arguments and error handling, tested on Node.js and Bun.

### Which runtimes the `vargai` package supports

| Import | Node.js 20+ | Bun |
|---|---|---|
| `vargai`, `vargai/ai`, `vargai/core`, `vargai/providers`, `vargai/definitions`, `vargai/file`, `vargai/editly` | yes, as ES modules (`import`), with types | yes |
| `vargai/react`, `vargai/studio`, `vargai/jsx-runtime`, `vargai/jsx-dev-runtime` (the deprecated JSX API) | no: the import throws one line that says it needs Bun | yes |
| the `vargai` command installed by npm (`npx vargai`) | no, it is a Bun script; use the standalone `vargai` from `curl -fsSL https://varg.ai/install \| sh` | yes |

This holds for releases after `0.4.0-alpha125`. That release and the ones before it ship TypeScript sources only: `npm install vargai` succeeds and every import then fails on Node.js with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. With those, run your code with Bun or call the REST API as above.

On Node.js the package is ESM: use `import`, or `require()` on Node.js 20.19+ / 22.12+. Local video editing through `vargai/editly` and the local ffmpeg helpers need `ffmpeg` and `ffprobe` on `PATH` on either runtime. Cache and idempotency keys are the same on both runtimes, so a cache folder written under Bun is still hit under Node.js. CI installs the packed package on Node.js 20, 22 and 24 and loads every entry point ([`scripts/smoke-node.mjs`](scripts/smoke-node.mjs)).

**varg** is an open-source TypeScript SDK for AI video generation. One API key, one API — generate images, video, speech, music, lipsync, and captions through `varg.*` providers. Write videos as JSX components (like React), render locally or in the cloud.

## Get started

### For AI agents (recommended)

Install the varg skill into Claude Code, Cursor, Windsurf, or any agent that supports skills. Zero code — just prompt.

```bash
# 1. Install the varg skill
npx -y skills add vargHQ/skills --all --copy -y

# 2. Set your API key (get one at varg.ai/dashboard/api; a new account gets 200 free credits, $2.00, once it adds a card; saving it charges nothing)
export VARG_API_KEY=varg_live_xxx

# 3. Create your first video
claude "create a 10-second product video for white sneakers, 9:16, UGC style, with captions and background music"
```

The agent writes declarative JSX, varg handles AI generation + caching + rendering.

### For developers

```bash
# Install with bun (recommended)
bun install vargai

# Or with npm. On Node.js 20+, vargai, vargai/ai and the other non-JSX imports work;
# the JSX API (vargai/react) needs Bun. See "Which runtimes the vargai package supports".
npm install vargai

# Set up project (auth, skills, cache dirs)
bunx vargai init
```

`vargai init` signs you in, installs the agent skill and sets up your project structure.

Or ask your AI agent to create something from scratch.

## How it works

```
Your prompt / JSX code
        |
   varg API (api.varg.ai/v2)
   /     |      \        \
 Kling  Flux  ElevenLabs  Wan ...   (AI providers)
   \     |      /        /
    varg render engine
        |
   output.mp4
```

- **One API key** (`VARG_API_KEY`) routes to all providers through the varg API
- **Declarative JSX** — compose videos like React components with `<Clip>`, `<Video>`, `<Music>`, `<Captions>`
- **Automatic caching** — same props = instant cache hit at $0. Re-render without re-generating
- **Local or cloud** — render with `render()` from `vargai/react` locally, or submit via the cloud render endpoint (`POST https://api.varg.ai/v2/render`)

## Quick examples

### Image to video

```tsx
/** @jsxImportSource vargai */
import { Render, Clip, Image, Video } from "vargai/react";
import { varg } from "vargai/ai";

const character = Image({
  prompt: "cute kawaii orange cat, round body, big eyes, Pixar style",
  model: varg.imageModel("nano-banana-3"),
  aspectRatio: "9:16",
});

export default (
  <Render width={1080} height={1920}>
    <Clip duration={5}>
      <Video
        prompt={{ text: "cat waves hello, bounces happily", images: [character] }}
        model={varg.videoModel("kling-v3")}
      />
    </Clip>
  </Render>
);
```

```ts
// render.ts — the CLI no longer renders, so call render() yourself.
// hello.tsx needs the JSX pragma on its first line (see above).
import { render } from "vargai/react";
import video from "./hello.tsx";
await render(video, { output: "output/hello.mp4" });
```

### With music and captions

```tsx
import { Render, Clip, Image, Video, Speech, Captions, Music } from "vargai/react";
import { varg } from "vargai/ai";

const character = Image({
  model: varg.imageModel("nano-banana-3"),
  prompt: "friendly robot, blue metallic, expressive eyes",
  aspectRatio: "9:16",
});

const voiceover = Speech({
  model: varg.speechModel("eleven_v3"),
  voice: "adam",
  children: "Hello! I'm your AI assistant. Let me show you something cool!",
});

export default (
  <Render width={1080} height={1920}>
    <Music prompt="upbeat electronic, cheerful" model={varg.musicModel()} volume={0.15} />
    <Clip duration={5}>
      <Video
        prompt={{ text: "robot talking, subtle head movements", images: [character] }}
        model={varg.videoModel("kling-v3")}
      />
    </Clip>
    <Captions src={voiceover} style="tiktok" color="#ffffff" withAudio />
  </Render>
);
```

### Talking head with lipsync

```tsx
import { Render, Clip, Image, Video, Speech, Captions, Music } from "vargai/react";
import { varg } from "vargai/ai";

const voiceover = Speech({
  model: varg.speechModel("eleven_v3"),
  voice: "josh",
  children: "With varg, you can create any videos at scale!",
});

const baseCharacter = Image({
  prompt: "woman, sleek black bob hair, fitted black t-shirt, natural look",
  model: varg.imageModel("nano-banana-3"),
  aspectRatio: "9:16",
});

const animatedCharacter = Video({
  prompt: {
    text: "woman speaking naturally, subtle head movements, friendly expression",
    images: [baseCharacter],
  },
  model: varg.videoModel("kling-v3"),
});

export default (
  <Render width={1080} height={1920}>
    <Music prompt="modern tech ambient, subtle electronic" model={varg.musicModel()} volume={0.1} />
    <Clip duration={5}>
      <Video
        prompt={{ video: animatedCharacter, audio: voiceover }}
        model={varg.videoModel("sync-v2-pro")}
      />
    </Clip>
    <Captions src={voiceover} style="tiktok" color="#ffffff" withAudio />
  </Render>
);
```

## Components

| Component | Purpose | Key props |
|-----------|---------|-----------|
| `<Render>` | Root container | `width`, `height`, `fps` |
| `<Clip>` | Time segment | `duration`, `transition`, `cutFrom`, `cutTo` |
| `<Image>` | AI or static image | `prompt`, `src`, `model`, `zoom`, `aspectRatio`, `resize` |
| `<Video>` | AI or source video | `prompt`, `src`, `model`, `volume`, `cutFrom`, `cutTo` |
| `<Speech>` | Text-to-speech | `voice`, `model`, `volume`, `children` |
| `<Music>` | Background music | `prompt`, `src`, `model`, `volume`, `loop`, `ducking` |
| `<Title>` | Text overlay | `position`, `color`, `start`, `end` |
| `<Subtitle>` | Subtitle text | `backgroundColor` |
| `<Captions>` | Auto-generated subs | `src`, `srt`, `style`, `color`, `activeColor`, `withAudio` |
| `<Overlay>` | Positioned layer | `left`, `top`, `width`, `height`, `keepAudio` |
| `<Split>` | Side-by-side | `direction` |
| `<Slider>` | Before/after reveal | `direction` |
| `<Swipe>` | Tinder-style cards | `direction`, `interval` |
| `<TalkingHead>` | Animated character | `character`, `src`, `voice`, `model`, `lipsyncModel` |
| `<Packshot>` | End card with CTA | `background`, `logo`, `cta`, `blinkCta` |

### Caption styles

```tsx
<Captions src={voiceover} style="tiktok" />     // word-by-word highlight
<Captions src={voiceover} style="karaoke" />    // fill left-to-right
<Captions src={voiceover} style="bounce" />     // words bounce in
<Captions src={voiceover} style="typewriter" /> // typing effect
```

### Transitions

67 GL transitions available:

```tsx
<Clip transition={{ name: "fade", duration: 0.5 }}>
<Clip transition={{ name: "crossfade", duration: 0.5 }}>
<Clip transition={{ name: "wipeleft", duration: 0.5 }}>
<Clip transition={{ name: "cube", duration: 0.8 }}>
```

## Models

All models are accessed through `varg.*` — one API key, one provider.

```typescript
import { varg } from "vargai/ai";
```

### Video

| Model | Use case |
|-------|----------|
| `varg.videoModel("kling-v3")` | Best quality, latest |
| `varg.videoModel("kling-v3-standard")` | Good quality, cheaper |
| `varg.videoModel("kling-v2.5")` | Previous gen, reliable |
| `varg.videoModel("wan-2.5")` | Good for characters |
| `varg.videoModel("minimax")` | Alternative |
| `varg.videoModel("sync-v2-pro")` | Lipsync (video + audio) |

### Image

| Model | Use case |
|-------|----------|
| `varg.imageModel("nano-banana-3")` | Default: precise lettering, transparent PNGs, edits with `images`, up to 8K |
| `varg.imageModel("nano-banana-pro")` | Versatile, fast |
| `varg.imageModel("nano-banana-pro/edit")` | Image-to-image editing |
| `varg.imageModel("flux-schnell")` | Fast generation |
| `varg.imageModel("flux-pro")` | High quality |
| `varg.imageModel("recraft-v3")` | Alternative |

### Audio

| Model | Use case |
|-------|----------|
| `varg.speechModel("eleven_v3")` | Text-to-speech |
| `varg.speechModel("eleven_multilingual_v2")` | Multilingual TTS |
| `varg.musicModel()` | Music generation |
| `varg.transcriptionModel("whisper")` | Speech-to-text |

Prices change with the model, the duration and the size: [varg.ai/models](https://varg.ai/models) lists them, and `POST /v2/estimate` prices one request without running it. 1 credit = $0.01. Cache hits are always free.

## CLI

```bash
bunx vargai login                              # sign in (email OTP or API key)
bunx vargai init                               # set up project (auth + skills)
bunx vargai balance                            # check credit balance
bunx vargai topup                              # add credits
bunx vargai run image --prompt "sunset"        # generate a single image
bunx vargai run video --prompt "ocean waves"   # generate a single video
bunx vargai list                               # list available models and actions
```

Everything the [varg MCP server](https://github.com/vargHQ/mcp) does is a command too, tool for tool. The standalone `vargai` (one file, no Node or Bun) installs with:

```bash
curl -fsSL https://varg.ai/install | sh        # macOS, Linux
irm https://varg.ai/install.ps1 | iex          # Windows
vargai update                                  # later: the latest release
```

```bash
vargai search "captions for reels"             # varg how to: skills, guides, presets (no key)
vargai install remotion-captions               # install a skill into your agent (no key)
vargai version                                 # this version and the latest (no key)
vargai tools                                   # every MCP tool; ○ = no key needed
vargai login                                   # then: account, balance, every model
vargai generate_image "a red fox"              # any MCP tool, options from its schema
vargai help generate_video                     # a tool's options
```

From the npm package (`bunx vargai …`) the same commands work as `vargai mcp <tool>`, and they use the installed binary when there is one. The SDK commands (`init`, `run`, `list`…) run on Bun either way. The CLI does not render JSX/TSX any more. Releases: [`cli-v*`](https://github.com/vargHQ/sdk/releases).

## Environment

```bash
# Required — one key for everything
VARG_API_KEY=varg_live_xxx
```

Get your API key at [varg.ai/dashboard/api](https://varg.ai/dashboard/api). A new account gets 200 free credits ($2.00) once it adds a card the bank confirms (saving the card charges nothing); after that you pay each model's provider price, listed at [varg.ai/models](https://varg.ai/models). Bun auto-loads `.env` files.

<details>
<summary>Bring your own keys (optional)</summary>

You can use provider keys directly if you prefer:

```bash
FAL_API_KEY=fal_xxx                # fal.ai direct
ELEVENLABS_API_KEY=xxx             # ElevenLabs direct
OPENAI_API_KEY=sk_xxx              # OpenAI / Sora
REPLICATE_API_TOKEN=r8_xxx         # Replicate
KREA_API_KEY=xxx                   # Krea direct (krea.imageModel("krea"))
```

See the [BYOK docs](https://docs.varg.ai/sdk/byok) for details.

</details>

## Pricing

| Action | Model | Credits | Cost |
|--------|-------|---------|------|
| Image | nano-banana-3 | 5 | $0.05 |
| Image | flux-pro | 25 | $0.25 |
| Video (5s) | kling-v3 | 150 | $1.50 |
| Speech | eleven_v3 | 25 | $0.25 |
| Music | music_v1 | 25 | $0.25 |
| Cache hit | any | 0 | $0.00 |

A typical 3-clip video costs $2-5. Cache hits are always free.

## Star History

<img width="2832" height="2253" alt="star-history-202643" src="https://github.com/user-attachments/assets/63e84279-d756-43a9-b328-118fb69ed2d5" />


## Discord 

[https://discord.com/channels/1463766525117861922/1463766526250188824
](https://discord.com/invite/VAecJay7R9)

## Contributing

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for development setup.

## License

Apache-2.0 — see [LICENSE.md](LICENSE.md)
