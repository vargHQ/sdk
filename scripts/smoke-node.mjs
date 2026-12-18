#!/usr/bin/env node
/**
 * Smoke test: does the `vargai` package work on plain Node.js, installed the
 * way people install it?
 *
 *   node scripts/smoke-node.mjs                        this checkout
 *   node scripts/smoke-node.mjs vargai@0.4.0-alpha125  a published version
 *   node scripts/smoke-node.mjs ./vargai-1.2.3.tgz     a tarball
 *
 * It packs the package with `npm pack` (which runs the build through
 * `prepack`, so Bun has to be on PATH), installs the tarball with npm into an
 * empty temporary folder, and then, with the `node` that runs this script:
 *
 *   1. imports every Node entry point as ESM, each in its own process;
 *   2. checks that the Bun-only entry points fail with one clear line;
 *   3. runs examples/api/07-sdk-generate-image.mjs against a stand-in API on
 *      127.0.0.1, so a whole generation goes through the installed package;
 *   4. type-checks a small consumer file under "moduleResolution": "nodenext".
 *
 * Everything runs one step at a time: no parallel workers. Nothing calls
 * api.varg.ai and nothing is charged. Exit code 1 when any check fails.
 * `--keep` leaves the temporary folder in place and prints its path.
 */
import { spawn } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const spec = args.find((arg) => !arg.startsWith("--"));
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/** Entry points that must load on Node.js, with one export each must have. */
const NODE_ENTRIES = {
  vargai: "fal",
  "vargai/ai": "createVarg",
  "vargai/core": "registry",
  "vargai/providers": "falProvider",
  "vargai/definitions": "allDefinitions",
  "vargai/file": "File",
  "vargai/editly": "editly",
};
/** Entry points that need Bun and must say so. */
const BUN_ONLY = [
  "vargai/react",
  "vargai/studio",
  "vargai/jsx-runtime",
  "vargai/jsx-dev-runtime",
];

function run(command, commandArgs, options = {}) {
  return new Promise((done) => {
    const child = spawn(command, commandArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) =>
      done({ code: 1, stdout, stderr: `${stderr}${error.message}` }),
    );
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}

const results = [];
function report(ok, name, detail = "") {
  results.push({ ok, name });
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}
const firstLine = (text) =>
  text
    .trim()
    .split("\n")
    .find((line) => /error|ERR_/i.test(line))
    ?.trim()
    .slice(0, 220) ??
  text.trim().split("\n")[0] ??
  "";

const work = await mkdtemp(join(tmpdir(), "vargai-smoke-"));
const app = join(work, "app");
await mkdir(app);
let failedSetup = "";

try {
  // -------------------------------------------------------------------------
  // Pack and install
  // -------------------------------------------------------------------------
  let install = spec;
  if (!install) {
    const pack = await run(
      NPM,
      ["pack", "--json", "--pack-destination", work],
      { cwd: ROOT },
    );
    if (pack.code !== 0) {
      failedSetup = `npm pack failed:\n${pack.stderr || pack.stdout}`;
    } else {
      // Lifecycle scripts may print before the JSON: take the last array.
      const json = pack.stdout.slice(pack.stdout.lastIndexOf("\n[") + 1);
      const [info] = JSON.parse(json);
      install = join(work, info.filename);
      const files = new Set(info.files.map((file) => file.path));
      const sizeMb = (info.size / 1024 / 1024).toFixed(1);
      console.log(
        `packed ${info.filename}: ${info.files.length} files, ${sizeMb} MB`,
      );
      for (const path of [
        "dist/index.js",
        "dist/index.d.ts",
        "dist/ai-sdk/index.js",
        "dist/ai-sdk/index.d.ts",
        "dist/bun-only/react.js",
        "src/index.ts",
      ]) {
        report(files.has(path), `the tarball contains ${path}`);
      }
    }
  } else if (/\.tgz$/.test(install)) {
    install = resolve(install);
  }

  if (!failedSetup) {
    await writeFile(
      join(app, "package.json"),
      `${JSON.stringify({ name: "vargai-smoke", private: true, type: "module" }, null, 2)}\n`,
    );
    console.log(`installing ${spec ?? "the tarball"} with npm into ${app}`);
    const installed = await run(
      NPM,
      ["install", install, "--no-audit", "--no-fund", "--loglevel=error"],
      { cwd: app },
    );
    if (installed.code !== 0) {
      failedSetup = `npm install failed:\n${installed.stderr || installed.stdout}`;
    }
  }
  if (failedSetup) {
    report(false, "pack and install", `\n${failedSetup}`);
    throw new Error("setup failed");
  }
  const version = JSON.parse(
    await readFile(join(app, "node_modules/vargai/package.json"), "utf8"),
  ).version;
  console.log(`vargai ${version} on Node.js ${process.version}\n`);

  const node = (code, options = {}) =>
    run(process.execPath, ["--input-type=module", "-e", code], {
      cwd: app,
      ...options,
    });

  // -------------------------------------------------------------------------
  // 1. Node entry points load as ESM
  // -------------------------------------------------------------------------
  for (const [entry, expected] of Object.entries(NODE_ENTRIES)) {
    const loaded = await node(
      `const m = await import(${JSON.stringify(entry)});
       if (!(${JSON.stringify(expected)} in m)) throw new Error("no export named ${expected}");
       console.log(Object.keys(m).length);`,
    );
    report(
      loaded.code === 0,
      `import("${entry}")`,
      loaded.code === 0
        ? `${loaded.stdout.trim()} exports`
        : firstLine(loaded.stderr),
    );
  }

  // require() of an ES module: Node.js 20.19+ and 22.12+.
  if (process.features.require_module) {
    const required = await run(
      process.execPath,
      [
        "-e",
        `const m = require("vargai/ai"); if (typeof m.createVarg !== "function") throw new Error("no createVarg");`,
      ],
      { cwd: app },
    );
    report(
      required.code === 0,
      `require("vargai/ai")`,
      required.code === 0 ? "" : firstLine(required.stderr),
    );
  }

  // -------------------------------------------------------------------------
  // 2. Bun-only entry points say so in one line
  // -------------------------------------------------------------------------
  for (const entry of BUN_ONLY) {
    const loaded = await node(
      `try { await import(${JSON.stringify(entry)}); console.log(JSON.stringify({ loaded: true })); }
       catch (e) { console.log(JSON.stringify({ code: e.code, message: e.message })); }`,
    );
    let outcome = {};
    try {
      outcome = JSON.parse(loaded.stdout);
    } catch {}
    const clear =
      outcome.code === "ERR_VARG_BUN_ONLY" &&
      !outcome.message.includes("\n") &&
      outcome.message.includes(entry) &&
      outcome.message.includes("Bun");
    report(
      clear,
      `import("${entry}") fails with one line that names Bun`,
      clear
        ? ""
        : `got ${outcome.code ?? "no error"}: ${firstLine(outcome.message ?? loaded.stderr)}`,
    );
  }

  // -------------------------------------------------------------------------
  // 3. The SDK example, end to end against a stand-in API
  // -------------------------------------------------------------------------
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const seen = [];
  let polls = 0;
  const server = createServer((req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      seen.push({
        method: req.method,
        path: req.url,
        key: req.headers["idempotency-key"],
        auth: req.headers.authorization,
        body: raw ? JSON.parse(raw) : null,
      });
      const job = { id: "job_smoke", status: "running", output: null };
      if (req.method === "POST" && req.url === "/v2/image") {
        return json(202, job);
      }
      // The SDK reads a job with ?wait=, so the query is not part of the match.
      if (
        req.method === "GET" &&
        req.url?.split("?")[0] === "/v2/jobs/job_smoke"
      ) {
        polls += 1;
        // The first read finds the job running, the second finds it done.
        if (polls < 2) return json(200, job);
        return json(200, {
          ...job,
          status: "completed",
          output: {
            version: "v1",
            outputs: [
              { url: `${origin}/files/out.png`, media_type: "image/png" },
            ],
          },
        });
      }
      if (req.method === "GET" && req.url === "/files/out.png") {
        res.writeHead(200, { "content-type": "image/png" });
        return res.end(PNG);
      }
      json(404, {
        error: { code: "not_found", message: `No route: ${req.url}` },
      });
    });
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const example = "07-sdk-generate-image.mjs";
    await copyFile(join(ROOT, "examples/api", example), join(app, example));
    const out = join(app, "out.png");
    const ran = await run(process.execPath, [example, "a red fox", out], {
      cwd: app,
      env: {
        PATH: process.env.PATH ?? "",
        VARG_API_KEY: "varg_test_smoke",
        VARG_BASE_URL: `http://127.0.0.1:${server.address().port}/v2`,
      },
    });
    let printed = {};
    try {
      printed = JSON.parse(ran.stdout.trim().split("\n").pop());
    } catch {}
    const create = seen.find((r) => r.method === "POST");
    const saved = await readFile(out).catch(() => Buffer.alloc(0));
    const ok =
      ran.code === 0 &&
      printed.bytes === PNG.length &&
      printed.media_type === "image/png" &&
      saved.equals(PNG) &&
      create?.auth === "Bearer varg_test_smoke" &&
      /^varg-sdk-image-[0-9a-f]+$/.test(create?.key ?? "") &&
      create?.body?.model === "nano_banana_3" &&
      seen.filter((r) => r.method === "POST").length === 1;
    report(
      ok,
      `examples/api/${example} generates and saves an image`,
      ok
        ? `(Idempotency-Key ${create.key})`
        : `exit ${ran.code}: ${firstLine(ran.stderr) || ran.stdout.trim()}`,
    );
  } finally {
    await new Promise((closed) => server.close(closed));
  }

  // -------------------------------------------------------------------------
  // 4. The declarations resolve for a TypeScript project on Node.js
  // -------------------------------------------------------------------------
  await writeFile(
    join(app, "check.ts"),
    `import { fal } from "vargai";
import { createVarg, File, generateVideo, type VargProvider } from "vargai/ai";
import { registry } from "vargai/core";
import { allDefinitions } from "vargai/definitions";
import { editly } from "vargai/editly";
import { File as FileAgain } from "vargai/file";
import { falProvider } from "vargai/providers";

const varg: VargProvider = createVarg({ apiKey: "key" });
const model = varg.videoModel("seedance_2_5");
const file: File = FileAgain.fromUrl("https://example.com/a.png");
export const used = [fal, model, file, registry, allDefinitions, editly, falProvider, generateVideo];

// Each line below must be a type error. If the declarations did not resolve,
// everything would be \`any\`, nothing would be an error, and tsc would fail here.
// @ts-expect-error apiKey is a string
createVarg({ apiKey: 1 });
// @ts-expect-error fromUrl takes a string
File.fromUrl(1);
// @ts-expect-error there is no such method
registry.noSuchMethod();
`,
  );
  await writeFile(
    join(app, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "es2022",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        files: ["check.ts"],
      },
      null,
      2,
    )}\n`,
  );
  // npm installs the `typescript` peer dependency next to the package.
  const tsc = await run(
    process.execPath,
    [join(app, "node_modules/typescript/bin/tsc"), "-p", "."],
    { cwd: app },
  );
  report(
    tsc.code === 0,
    `tsc accepts the types under "moduleResolution": "nodenext"`,
    tsc.code === 0
      ? ""
      : `\n${(tsc.stdout || tsc.stderr).trim().slice(0, 1500)}`,
  );
} catch (error) {
  if (error.message !== "setup failed") {
    report(false, "the smoke test itself", error.stack ?? String(error));
  }
} finally {
  if (keep) console.log(`\nkept ${work}`);
  else await rm(work, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(
  `\n${results.length - failed.length} of ${results.length} checks passed on Node.js ${process.version}`,
);
process.exit(failed.length === 0 ? 0 : 1);
