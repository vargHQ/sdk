/**
 * Helpers for code that has to load and run on both Bun and Node.js.
 *
 * The Node entry points of the package (vargai, vargai/ai, vargai/core,
 * vargai/providers, vargai/definitions, vargai/file, vargai/editly) are built
 * to dist/ by scripts/build.ts. That build fails when a `Bun.*` global or a
 * `bun` import is reachable from them, so those modules use the functions
 * below, which only need `node:` built-ins.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** True when `path` is an existing file. A directory answers false. */
export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function readFileBytes(path: string): Promise<Uint8Array> {
  const buffer = await readFile(path);
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** The file as an ArrayBuffer of exactly its own bytes. */
export async function readFileBuffer(path: string): Promise<ArrayBuffer> {
  const buffer = await readFile(path);
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

export function readFileText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

/** Writes a file and creates its parent folders first. */
export async function writeFileData(
  path: string,
  data: string | Uint8Array | ArrayBuffer,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    data instanceof ArrayBuffer ? new Uint8Array(data) : data,
  );
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

const MASK64 = 0xffffffffffffffffn;
const WYP0 = 0xa0761d6478bd642fn;
const WYP1 = 0xe7037ed1a0b428dbn;
const WYP2 = 0x8ebc6af09c88c6e3n;
const WYP3 = 0x589965cc75374cc3n;

/** 64x64 -> 128 bit multiply, folded: low half XOR high half. */
function mix(a: bigint, b: bigint): bigint {
  const product = a * b;
  return (product & MASK64) ^ (product >> 64n);
}

/**
 * Wyhash (final version 4, seed 0) of `bytes`: the function behind `Bun.hash`.
 * Written out so that Node.js computes the same cache and idempotency keys as
 * Bun. runtime.test.ts checks it against `Bun.hash` for every length.
 */
export function wyhash(bytes: Uint8Array): bigint {
  const length = bytes.length;
  const view = new DataView(bytes.buffer, bytes.byteOffset, length);
  const read8 = (offset: number) => view.getBigUint64(offset, true);
  const read4 = (offset: number) => BigInt(view.getUint32(offset, true));

  let state0 = mix(WYP0, WYP1);
  let state1 = state0;
  let state2 = state0;
  let a = 0n;
  let b = 0n;

  if (length <= 16) {
    if (length >= 4) {
      const end = length - 4;
      const quarter = (length >> 3) << 2;
      a = (read4(0) << 32n) | read4(quarter);
      b = (read4(end) << 32n) | read4(end - quarter);
    } else if (length > 0) {
      a = BigInt(
        ((bytes[0] as number) << 16) |
          ((bytes[length >> 1] as number) << 8) |
          (bytes[length - 1] as number),
      );
    }
  } else {
    let i = 0;
    if (length >= 48) {
      while (i + 48 < length) {
        state0 = mix(read8(i) ^ WYP1, read8(i + 8) ^ state0);
        state1 = mix(read8(i + 16) ^ WYP2, read8(i + 24) ^ state1);
        state2 = mix(read8(i + 32) ^ WYP3, read8(i + 40) ^ state2);
        i += 48;
      }
      state0 ^= state1 ^ state2;
    }
    while (i + 16 < length) {
      state0 = mix(read8(i) ^ WYP1, read8(i + 8) ^ state0);
      i += 16;
    }
    a = read8(length - 16);
    b = read8(length - 8);
  }

  const product = (a ^ WYP1) * (b ^ state0);
  return mix(
    (product & MASK64) ^ WYP0 ^ BigInt(length),
    (product >> 64n) ^ WYP1,
  );
}

type NativeHash = (data: string | Uint8Array) => number | bigint;
const nativeHash = (globalThis as { Bun?: { hash?: NativeHash } }).Bun?.hash;

/**
 * Hex hash of a string (as UTF-8) or of bytes: `Bun.hash(data).toString(16)`.
 * The same input gives the same key on Bun and on Node.js, so a cache folder
 * filled under one runtime is still hit under the other.
 */
export function hashHex(data: string | Uint8Array): string {
  if (nativeHash) return nativeHash(data).toString(16);
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  return wyhash(bytes).toString(16);
}

// ---------------------------------------------------------------------------
// Child processes
// ---------------------------------------------------------------------------

export interface CommandResult {
  /** 127 when the program is not on PATH. */
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs a program with an argument list (no shell, so nothing needs quoting)
 * and resolves with its exit code and output. A non-zero exit does not throw.
 * With `inherit`, the program writes straight to this process's terminal and
 * `stdout` / `stderr` come back empty.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: { inherit?: boolean } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      stdio: options.inherit
        ? ["ignore", "inherit", "inherit"]
        : ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      resolve({
        exitCode: error.code === "ENOENT" ? 127 : 1,
        stdout: "",
        stderr:
          error.code === "ENOENT"
            ? `${command}: command not found. Install it and make sure it is on PATH.`
            : error.message,
      });
    });
    child.on("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
      });
    });
  });
}
