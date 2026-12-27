// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

// WhatsApp Status video tops out at 60 seconds; music is trimmed to fit.
export const MAX_STATUS_SECONDS = 60;

const AUDIO_EXTENSIONS = new Map([
  [".mp3", "MP3"], [".m4a", "M4A"], [".aac", "AAC"], [".ogg", "OGG"],
  [".opus", "OPUS"], [".wav", "WAV"], [".flac", "FLAC"]
]);
const CODEC_EXTENSIONS = { mp3: ".mp3", aac: ".m4a", opus: ".opus", vorbis: ".ogg", flac: ".flac" };

function run(command, args, { spawnProcess = spawn, signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawnProcess(command, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal });
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => { stdout = (stdout + data).slice(-64 * 1024); });
    child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-2000); });
    child.once("error", (error) => reject(error.code === "ENOENT"
      ? new Error("Music support needs FFmpeg. In Termux run: pkg install ffmpeg") : error));
    child.once("close", (code) => {
      if (signal?.aborted) { reject(new DOMException("Music processing cancelled", "AbortError")); return; }
      if (code === 0) resolve(stdout);
      else reject(new Error(`FFmpeg failed: ${stderr.trim().split("\n").at(-1) || `exit ${code}`}`));
    });
  });
}

async function probe(file, options) {
  const stdout = await run("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_type,codec_name,width,height:format=duration", "-of", "json", "-i", file], options);
  try { return JSON.parse(stdout); }
  catch { throw new Error("Cannot read media metadata."); }
}

export async function inspectAudio(filePath, { allowNoExtension = false, signal, spawnProcess } = {}) {
  if (!filePath) throw new Error("--music requires a file path.");
  const file = path.resolve(filePath);
  const info = await stat(file);
  if (!info.isFile() || info.size === 0) throw new Error("Music must be a non-empty regular file.");
  const extension = path.extname(file).toLowerCase();
  if (!(allowNoExtension && !extension) && !AUDIO_EXTENSIONS.has(extension)) {
    throw new Error("Select an MP3, M4A, AAC, OGG, OPUS, WAV or FLAC music file.");
  }
  const metadata = await probe(file, { signal, spawnProcess });
  const stream = metadata.streams?.find((item) => item.codec_type === "audio");
  const duration = Number(metadata.format?.duration);
  if (!stream || !Number.isFinite(duration) || duration <= 0) {
    throw new Error("Music file has no readable audio track.");
  }
  const detectedExtension = CODEC_EXTENSIONS[stream.codec_name]
    || (stream.codec_name?.startsWith("pcm") ? ".wav" : extension || ".m4a");
  return {
    file, filename: path.basename(file), extension, size: info.size, kind: "audio",
    format: AUDIO_EXTENSIONS.get(detectedExtension) || stream.codec_name.toUpperCase(),
    detectedExtension, duration, codec: stream.codec_name
  };
}

// Accepts plain seconds ("90"), "m:ss" ("1:30") or "h:mm:ss".
export function parseTimeOffset(value) {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  const parts = text.split(":");
  if (parts.length > 3 || parts.some((part) => !/^\d+(\.\d+)?$/.test(part))) {
    throw new Error(`Invalid time "${value}". Use seconds or m:ss, for example 0:18.`);
  }
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

export function formatDuration(seconds) {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// Attach a music file to a photo or video, producing one MP4 Status video.
// Photo: still image held for the music length. Video: picture stream copied
// untouched, only the audio is replaced. Music fades out over the last second.
export async function muxMusic({ media, audio, start = 0, end, outputFile, signal, spawnProcess } = {}) {
  if (!Number.isFinite(start) || start < 0) throw new Error("Music start must be 0 or more seconds.");
  if (start >= audio.duration) throw new Error(`Music start ${formatDuration(start)} is past the end of the track (${formatDuration(audio.duration)}).`);
  if (end !== undefined && (!Number.isFinite(end) || end <= start)) {
    throw new Error(`Music end must be after the start (${formatDuration(start)}), for example ${formatDuration(start)}-${formatDuration(start + 30)}.`);
  }
  let limit = Math.min(MAX_STATUS_SECONDS, audio.duration - start, end === undefined ? Infinity : end - start);
  if (media.kind === "video") {
    const metadata = await probe(media.file, { signal, spawnProcess });
    const videoDuration = Number(metadata.format?.duration);
    if (Number.isFinite(videoDuration) && videoDuration > 0) limit = Math.min(limit, videoDuration);
  }
  const fade = limit > 2 ? ["-af", `afade=t=out:st=${(limit - 1).toFixed(2)}:d=1`] : [];
  const audioArgs = ["-c:a", "aac", "-b:a", "192k", ...fade];
  const args = media.kind === "image"
    ? ["-loop", "1", "-framerate", "10", "-i", media.file,
       "-ss", String(start), "-i", audio.file,
       "-map", "0:v:0", "-map", "1:a:0", "-t", limit.toFixed(2),
       "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
       "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", ...audioArgs]
    : ["-i", media.file, "-ss", String(start), "-i", audio.file,
       "-map", "0:v:0", "-map", "1:a:0", "-t", limit.toFixed(2),
       "-c:v", "copy", ...audioArgs];
  await run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", ...args,
    "-movflags", "+faststart", "-y", outputFile], { signal, spawnProcess });
  return { file: outputFile, duration: limit };
}
