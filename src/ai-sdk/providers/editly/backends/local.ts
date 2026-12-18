import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { runCommand } from "../../../../runtime";
import { File } from "../../../file";
import type {
  FFmpegBackend,
  FFmpegInput,
  FFmpegRunOptions,
  FFmpegRunResult,
  FilePath,
  VideoInfo,
} from "./types";

export class LocalBackend implements FFmpegBackend {
  readonly name = "local";

  async ffprobe(input: string): Promise<VideoInfo> {
    const probe = await runCommand("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=width,height,r_frame_rate,codec_type",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      input,
    ]);
    if (probe.exitCode !== 0) {
      throw new Error(
        `ffprobe failed (exit ${probe.exitCode}): ${probe.stderr.trim() || "unknown error"}`,
      );
    }
    const result = JSON.parse(probe.stdout);

    const videoStream = result.streams?.find(
      (s: { codec_type: string }) => s.codec_type === "video",
    );
    const hasAudio = result.streams?.some(
      (s: { codec_type: string }) => s.codec_type === "audio",
    );
    const parsedDuration = parseFloat(result.format?.duration ?? "0");
    const duration = Number.isFinite(parsedDuration) ? parsedDuration : 0;

    let fps: number | undefined;
    const framerateStr: string | undefined = videoStream?.r_frame_rate;
    if (framerateStr) {
      const parts = framerateStr.split("/").map(Number);
      const num = parts[0];
      const den = parts[1];
      if (den && den > 0 && num) fps = num / den;
    }

    return {
      duration,
      hasAudio: hasAudio === true,
      ...(videoStream?.width != null ? { width: videoStream.width } : {}),
      ...(videoStream?.height != null ? { height: videoStream.height } : {}),
      ...(fps != null ? { fps } : {}),
      ...(framerateStr != null ? { framerateStr } : {}),
    };
  }

  async resolvePath(path: FilePath): Promise<string> {
    if (typeof path === "string") return path;
    return path.url ?? (await path.toTempFile());
  }

  private async buildInputArgs(inputs: FFmpegInput[]): Promise<string[]> {
    const args: string[] = [];
    for (const input of inputs) {
      if (input instanceof File) {
        args.push("-i", await this.resolvePath(input));
      } else if (typeof input === "string") {
        args.push("-i", input);
      } else if ("raw" in input) {
        args.push(...input.raw);
      } else {
        if (input.options) args.push(...input.options);
        args.push("-i", await this.resolvePath(input.path));
      }
    }
    return args;
  }

  async run(options: FFmpegRunOptions): Promise<FFmpegRunResult> {
    const {
      inputs,
      filterComplex,
      videoFilter,
      outputArgs = [],
      outputPath,
      verbose,
    } = options;

    const inputArgs = await this.buildInputArgs(inputs);

    const ffmpegArgs = [
      "-hide_banner",
      "-loglevel",
      verbose ? "info" : "error",
      ...inputArgs,
      ...(filterComplex ? ["-filter_complex", filterComplex] : []),
      ...(videoFilter ? ["-vf", videoFilter] : []),
      ...outputArgs,
      "-y",
      outputPath,
    ];

    // Ensure the output directory exists (ffmpeg cannot create directories)
    mkdirSync(dirname(outputPath), { recursive: true });

    if (verbose) {
      console.log("ffmpeg", ffmpegArgs.join(" "));
    }

    const result = await runCommand("ffmpeg", ffmpegArgs);

    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim();
      throw new Error(
        `ffmpeg failed (exit ${result.exitCode}): ${stderr || "unknown error"}`,
      );
    }

    return { output: { type: "file", path: outputPath } };
  }
}

export const localBackend = new LocalBackend();
