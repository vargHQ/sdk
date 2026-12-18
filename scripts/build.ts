#!/usr/bin/env bun
/**
 * Builds dist/: the JavaScript and the .d.ts files that Node.js and
 * TypeScript load when a project imports `vargai`. Bun keeps loading src/
 * through the `bun` condition of each export, so nothing changes for Bun.
 *
 *   bun run build              JavaScript + declarations
 *   bun scripts/build.ts --js  JavaScript only (under a second)
 *
 * `prepack` runs this, so `npm pack`, `npm publish` and `bun publish` always
 * ship a fresh dist/. dist/ is not committed.
 *
 * What to build is read from `exports` in package.json:
 *   - an export with an `import` condition is a Node entry point. Its `bun`
 *     condition names the source file, and it is bundled to the `import` path.
 *   - an export whose `default` is under dist/bun-only/ runs on Bun only. It
 *     gets a one-line module that throws a clear error on any other runtime.
 *
 * The build fails when a Node entry point still reaches a Bun-only API or
 * imports a package that is not a dependency. Use src/runtime.ts instead.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const jsOnly = process.argv.includes("--js");

type Conditions = Record<string, string>;
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  exports: Record<string, Conditions | string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const fail = (message: string): never => {
  console.error(`build failed: ${message}`);
  process.exit(1);
};

const nodeEntries: { subpath: string; source: string; output: string }[] = [];
const bunOnly: { subpath: string; output: string }[] = [];
for (const [subpath, conditions] of Object.entries(pkg.exports)) {
  if (typeof conditions === "string") continue; // "./package.json"
  const source = conditions.bun;
  if (!source || !existsSync(join(ROOT, source))) {
    fail(`exports["${subpath}"].bun must name a source file, got ${source}`);
  }
  if (conditions.import) {
    const expected = `./dist/${relative("src", source as string).replace(/\.tsx?$/, ".js")}`;
    if (conditions.import !== expected) {
      fail(
        `exports["${subpath}"].import is ${conditions.import}, but ${source} builds to ${expected}`,
      );
    }
    nodeEntries.push({
      subpath,
      source: source as string,
      output: conditions.import,
    });
  } else if (conditions.default?.startsWith("./dist/bun-only/")) {
    bunOnly.push({ subpath, output: conditions.default });
  } else {
    fail(
      `exports["${subpath}"] needs an "import" condition (a Node entry point) or a "default" under ./dist/bun-only/ (Bun only)`,
    );
  }
}

await rm(DIST, { recursive: true, force: true });

// ---------------------------------------------------------------------------
// 1. JavaScript: one ESM bundle per Node entry point, shared code in chunks,
//    every npm package left as an import.
// ---------------------------------------------------------------------------

const result = await Bun.build({
  entrypoints: nodeEntries.map((entry) => join(ROOT, entry.source)),
  root: join(ROOT, "src"),
  outdir: DIST,
  target: "node",
  format: "esm",
  splitting: true,
  packages: "external",
  naming: { chunk: "chunks/[name]-[hash].[ext]" },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  fail("bun build reported errors");
}

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });

for (const entry of nodeEntries) {
  if (!existsSync(join(ROOT, entry.output))) {
    fail(`${entry.output} was not written for exports["${entry.subpath}"]`);
  }
}

// Nothing Bun-only may be left in what Node.js loads.
const FORBIDDEN: [RegExp, string][] = [
  [/(?<![.\w$])Bun\s*\.\s*[A-Za-z_$]+/g, "a Bun.* global"],
  [
    /(?:from|import|require)\s*\(?\s*["']bun(?::[\w/-]+)?["']/g,
    "an import of bun",
  ],
  [
    /import\.meta\.(?:dir|path|file)\b/g,
    "import.meta.dir / .path / .file (Bun only)",
  ],
];
const allowed = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
]);
const problems: string[] = [];
const scripts = walk(DIST).filter((path) => path.endsWith(".js"));
for (const path of scripts) {
  const code = readFileSync(path, "utf8");
  const name = relative(ROOT, path);
  for (const [pattern, what] of FORBIDDEN) {
    for (const match of code.matchAll(pattern)) {
      const line = code.slice(0, match.index).split("\n").length;
      problems.push(`${name}:${line} has ${what}: ${match[0]}`);
    }
  }
  for (const match of code.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g,
  )) {
    const specifier = match[1] as string;
    if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
    const parts = specifier.split("/");
    const packageName = specifier.startsWith("@")
      ? parts.slice(0, 2).join("/")
      : (parts[0] as string);
    if (!allowed.has(packageName)) {
      problems.push(
        `${name} imports "${specifier}", which is not in dependencies or peerDependencies`,
      );
    }
  }
}
if (problems.length > 0) {
  fail(
    `the Node build is not runtime-neutral:\n  ${[...new Set(problems)].join("\n  ")}\nUse the helpers in src/runtime.ts, or keep the code behind a Bun-only export.`,
  );
}

// ---------------------------------------------------------------------------
// 2. Bun-only exports: a module that says so in one line.
// ---------------------------------------------------------------------------

for (const { subpath, output } of bunOnly) {
  const name = `vargai${subpath.slice(1)}`;
  const message = `${name} needs the Bun runtime (https://bun.sh); it does not run on Node.js. On Node.js, import "vargai/ai" or call the REST API: https://github.com/vargHQ/sdk/tree/main/examples/api`;
  await mkdir(dirname(join(ROOT, output)), { recursive: true });
  await writeFile(
    join(ROOT, output),
    `const error = new Error(${JSON.stringify(message)});\nerror.code = "ERR_VARG_BUN_ONLY";\nerror.stack = \`Error: \${error.message}\`;\nthrow error;\n`,
  );
}

// ---------------------------------------------------------------------------
// 3. Declarations: tsc writes one .d.ts per source file, then every relative
//    import gets its real file name, which TypeScript needs under
//    "moduleResolution": "node16" / "nodenext".
// ---------------------------------------------------------------------------

if (!jsOnly) {
  const tsc = Bun.spawnSync(
    [
      process.execPath,
      "x",
      "tsc",
      "-p",
      "tsconfig.build.json",
      "--outDir",
      DIST,
    ],
    { cwd: ROOT, stdout: "inherit", stderr: "inherit" },
  );
  if (tsc.exitCode !== 0) fail("tsc could not write the declarations");

  const declarations = walk(DIST).filter((path) => path.endsWith(".d.ts"));
  const unresolved: string[] = [];
  for (const path of declarations) {
    const before = readFileSync(path, "utf8");
    const after = before.replace(
      /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']*|\.{1,2})\2/g,
      (whole, lead: string, quote: string, specifier: string) => {
        const target = resolve(dirname(path), specifier);
        if (existsSync(`${target}.d.ts`)) {
          return `${lead}${quote}${specifier}.js${quote}`;
        }
        if (existsSync(join(target, "index.d.ts"))) {
          return `${lead}${quote}${specifier.replace(/\/$/, "")}/index.js${quote}`;
        }
        unresolved.push(`${relative(ROOT, path)}: ${specifier}`);
        return whole;
      },
    );
    if (after !== before) await writeFile(path, after);
  }
  if (unresolved.length > 0) {
    fail(
      `declarations import files that were not emitted:\n  ${unresolved.join("\n  ")}`,
    );
  }
  for (const entry of nodeEntries) {
    const types = (pkg.exports[entry.subpath] as Conditions).types;
    if (!types || !existsSync(join(ROOT, types))) {
      fail(
        `exports["${entry.subpath}"].types (${types}) was not written by tsc`,
      );
    }
  }
}

const bytes = scripts.reduce((sum, path) => sum + statSync(path).size, 0);
console.log(
  `dist/: ${nodeEntries.length} Node entry points (${nodeEntries.map((e) => e.subpath).join(", ")}), ${scripts.length} files, ${Math.round(bytes / 1024)} KB of JavaScript${jsOnly ? "" : ", declarations"}; ${bunOnly.length} Bun-only exports (${bunOnly.map((e) => e.subpath).join(", ")})`,
);
