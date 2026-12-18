import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hashHex,
  isFile,
  readFileBuffer,
  readFileBytes,
  readFileText,
  runCommand,
  writeFileData,
  wyhash,
} from "./runtime";

describe("wyhash", () => {
  test("matches Bun.hash for every length from 0 to 400 bytes", () => {
    let seed = 0x2545f491;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    for (let length = 0; length <= 400; length++) {
      for (let round = 0; round < 4; round++) {
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = next() & 0xff;
        expect(wyhash(bytes)).toBe(BigInt(Bun.hash(bytes)));
      }
    }
  });

  test("matches Bun.hash on a view into a larger buffer and on 1 MB", () => {
    const big = new Uint8Array(1024 * 1024 + 7);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
    expect(wyhash(big)).toBe(BigInt(Bun.hash(big)));
    const view = big.subarray(13, 13 + 1000);
    expect(wyhash(view)).toBe(BigInt(Bun.hash(view)));
  });

  test("hashes strings as UTF-8, like Bun.hash", () => {
    for (const text of ["", "a", "varg", "привет, мир", "🎬".repeat(40)]) {
      expect(wyhash(new TextEncoder().encode(text)).toString(16)).toBe(
        Bun.hash(text).toString(16),
      );
      expect(hashHex(text)).toBe(Bun.hash(text).toString(16));
    }
    // A fixed value, so a change in Bun.hash itself is noticed too.
    expect(wyhash(new TextEncoder().encode("a")).toString(16)).toBe(
      "28d2053309d28531",
    );
  });
});

describe("files", () => {
  test("writeFileData creates parent folders; the readers return what was written", async () => {
    const dir = await mkdtemp(join(tmpdir(), "varg-runtime-"));
    try {
      const path = join(dir, "a", "b", "file.bin");
      const bytes = new Uint8Array([0, 1, 2, 250, 251, 252]);
      await writeFileData(path, bytes);
      expect(await isFile(path)).toBe(true);
      expect(await isFile(join(dir, "a"))).toBe(false);
      expect(await isFile(join(dir, "missing"))).toBe(false);
      expect([...(await readFileBytes(path))]).toEqual([...bytes]);
      const buffer = await readFileBuffer(path);
      expect(buffer.byteLength).toBe(bytes.length);
      expect([...new Uint8Array(buffer)]).toEqual([...bytes]);

      await writeFileData(path, bytes.buffer);
      expect([...(await readFile(path))]).toEqual([...bytes]);
      await writeFileData(join(dir, "text.txt"), "héllo");
      expect(await readFileText(join(dir, "text.txt"))).toBe("héllo");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("runCommand", () => {
  test("returns exit code, stdout and stderr without throwing", async () => {
    const ok = await runCommand(process.execPath, [
      "-e",
      "console.log('out'); console.error('err'); process.exit(3)",
    ]);
    expect(ok).toEqual({ exitCode: 3, stdout: "out\n", stderr: "err\n" });
  });

  test("passes arguments as they are, with no shell in between", async () => {
    const tricky = "a b; echo $HOME 'q' \"d\" %(id)s";
    const result = await runCommand(process.execPath, [
      "-e",
      "process.stdout.write(process.argv.at(-1))",
      tricky,
    ]);
    expect(result.stdout).toBe(tricky);
  });

  test("a program that is not installed answers 127 and says so", async () => {
    const result = await runCommand("varg-no-such-program-xyz", []);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain("command not found");
  });
});
