// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import { jidNormalizedUser } from "@whiskeysockets/baileys";
import { formatBytes, inspectMedia, prepareStatusPayload } from "./status-media.js";
import { log } from "./logger.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { formatDuration, inspectAudio, muxMusic } from "./music-mux.js";

export async function publishStatus(socket, {
  uploadPath,
  caption,
  statusRecipients,
  musicPath,
  musicStart = 0,
  musicEnd
}) {
  let media = await inspectMedia(uploadPath);
  let musicDirectory;
  try {
    if (musicPath) {
      const audio = await inspectAudio(musicPath);
      musicDirectory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-hd-music-"));
      const outputFile = path.join(musicDirectory, "status-music.mp4");
      const muxed = await muxMusic({ media, audio, start: musicStart, end: musicEnd, outputFile });
      log.info(`Music      : ${audio.filename} (${formatDuration(musicStart)}-${formatDuration(musicStart + muxed.duration)} of ${formatDuration(audio.duration)})`);
      media = await inspectMedia(muxed.file);
    }
    return await sendStatus(socket, { media, caption, statusRecipients, withMusic: Boolean(musicPath) });
  } finally {
    if (musicDirectory) await rm(musicDirectory, { recursive: true, force: true });
  }
}

async function sendStatus(socket, { media, caption, statusRecipients, withMusic }) {
  const senderJid = jidNormalizedUser(socket.user?.id);

  if (!senderJid) {
    throw new Error("Invalid sender account JID; upload cancelled.");
  }

  const normalizedRecipients = statusRecipients
    .map((jid) => jidNormalizedUser(jid))
    .filter(Boolean);

  const fanoutRecipients = [...new Set([senderJid, ...normalizedRecipients])];
  const { content, dimensions } = await prepareStatusPayload(media, caption);

  log.info(`File       : ${media.filename}`);
  log.info(`Size       : ${formatBytes(media.size)}`);
  if (dimensions) log.info(`Resolution : ${dimensions}`);
  log.info(`Audience   : ${normalizedRecipients.length} recipients + sender account`);
  log.info(withMusic
    ? "Quality    : music muxed with FFmpeg; video picture stream copied when present"
    : "Quality    : original source file preserved; no CLI re-encoding");
  log.info("Uploading Status…");

  const result = await socket.sendMessage("status@broadcast", content, {
    broadcast: true,
    statusJidList: fanoutRecipients,
    mediaUploadTimeoutMs: 180000
  });

  const messageId = result?.key?.id;
  if (messageId) {
    log.success("Upload request accepted by Baileys.");
    log.info(`Message ID : ${messageId}`);
  } else {
    log.warn("Baileys did not return a Message ID.");
  }
  log.info("Check My Status and recipient visibility to confirm publication.");
  return result;
}
