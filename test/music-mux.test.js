// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { formatDuration, inspectAudio, muxMusic, parseTimeOffset } from "../src/music-mux.js";
import { inspectMedia } from "../src/status-media.js";
import { parseCliOptions } from "../src/cli-options.js";
import { imageFile, temporary } from "./helpers.js";

const run = promisify(execFile);
const hasFfmpeg = await run("ffmpeg", ["-version"]).then(() => true, () => false);

async function tone(dir, seconds = 3) {
  const file = path.join(dir, "song.mp3");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
    "-codec:a", "libmp3lame", "-y", file]);
  return file;
}

test("music CLI options parse and validate the start offset", () => {
  const options = parseCliOptions(["--upload", "a.jpg", "--music", "song.mp3", "--music-start", "0:18", "--music-end", "1:00"]);
  assert.equal(options.musicPath, "song.mp3");
  assert.equal(options.musicStart, 18);
  assert.equal(options.musicEnd, 60);
  assert.equal(parseTimeOffset("90"), 90);
  assert.equal(parseTimeOffset(""), undefined);
  assert.throws(() => parseTimeOffset("1:xx"), /Invalid time/);
  assert.throws(() => parseCliOptions(["--music-start", "-1"]), /Invalid time/);
  assert.equal(formatDuration(65), "1:05");
});

test("inspectAudio reads duration and rejects non-music files", { skip: !hasFfmpeg }, async (t) => {
  const dir = await temporary(t);
  const audio = await inspectAudio(await tone(dir));
  assert.equal(audio.format, "MP3");
  assert.ok(audio.duration > 2.5 && audio.duration < 3.5);
  await assert.rejects(inspectAudio(await imageFile(dir)), /Select an MP3/);
});

test("photo plus music becomes an MP4 status video with sound", { skip: !hasFfmpeg }, async (t) => {
  const dir = await temporary(t);
  const media = await inspectMedia(await imageFile(dir));
  const audio = await inspectAudio(await tone(dir));
  const outputFile = path.join(dir, "out.mp4");
  const muxed = await muxMusic({ media, audio, start: 1, outputFile });
  assert.ok(muxed.duration > 1.5 && muxed.duration < 2.5);
  const result = await inspectMedia(outputFile);
  assert.equal(result.kind, "video");
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name",
    "-of", "csv", outputFile]);
  assert.match(stdout, /h264/);
  assert.match(stdout, /aac/);
  await assert.rejects(muxMusic({ media, audio, start: 99, outputFile }), /past the end/);
  const trimmed = await muxMusic({ media, audio, start: 0.5, end: 1.5, outputFile });
  assert.ok(Math.abs(trimmed.duration - 1) < 0.01);
  await assert.rejects(muxMusic({ media, audio, start: 2, end: 1, outputFile }), /after the start/);
});

test("video plus music keeps the picture and swaps the audio", { skip: !hasFfmpeg }, async (t) => {
  const dir = await temporary(t);
  const videoFile = path.join(dir, "clip.mp4");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=64x64:rate=10",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", videoFile]);
  const media = await inspectMedia(videoFile);
  const audio = await inspectAudio(await tone(dir, 5));
  const outputFile = path.join(dir, "out.mp4");
  const muxed = await muxMusic({ media, audio, outputFile });
  assert.ok(muxed.duration <= 2.1);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type",
    "-of", "csv", outputFile]);
  assert.match(stdout, /video/);
  assert.match(stdout, /audio/);
});
