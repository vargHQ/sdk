/**
 * 07: generate an image with the vargai SDK on Node.js and save it to a file.
 *
 * The other examples in this folder call the REST API with `fetch` and need no
 * install. This one uses the `vargai` npm package, which loads on Node.js 20+
 * (and on Bun) in releases after 0.4.0-alpha125.
 *
 * Setup:  npm install vargai ai        (in a folder of your own, next to this file)
 * Run:    VARG_API_KEY=<key> node 07-sdk-generate-image.mjs "a red fox in the snow" fox.png
 *         (Bun works too: bun 07-sdk-generate-image.mjs)
 * Calls:  POST /v2/image, then GET /v2/jobs/{id} every 2 seconds until the job
 *         is final, then downloads the file. The SDK sends an Idempotency-Key
 *         made from the request, so the same request never starts two jobs.
 * Cost:   about $0.05 (5 credits) with nano_banana_3 at 1K.
 * Time:   15 to 25 seconds.
 * Prints: one line of JSON on stdout: {"file", "bytes", "media_type"}.
 *
 * Not on Node.js: vargai/react, vargai/studio and the JSX runtimes need Bun
 * and say so when imported.
 */
import { writeFile } from "node:fs/promises";
import { generateImage } from "ai";
import { createVarg } from "vargai/ai";

const prompt =
  process.argv[2] ?? "a red fox in the snow, golden hour, 35mm photo";
const file = process.argv[3] ?? "image.png";

if (!process.env.VARG_API_KEY) {
  console.error(
    "error: VARG_API_KEY is not set. Create a key at https://varg.ai/dashboard/api and run again with VARG_API_KEY=<key>.",
  );
  process.exit(1);
}

const varg = createVarg({
  apiKey: process.env.VARG_API_KEY,
  // Optional. Default: https://api.varg.ai/v2
  ...(process.env.VARG_BASE_URL && { baseUrl: process.env.VARG_BASE_URL }),
});

try {
  console.error(`[varg] generating "${prompt}"`);
  const { image } = await generateImage({
    model: varg.imageModel("nano_banana_3"), // the default image model
    prompt,
    aspectRatio: "16:9",
    maxRetries: 0, // the SDK already resends a rate-limited create under the same key
  });
  await writeFile(file, image.uint8Array);
  console.log(
    JSON.stringify({
      file,
      bytes: image.uint8Array.length,
      media_type: image.mediaType,
    }),
  );
} catch (err) {
  console.error(`error: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
