// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withPickedMedia } from "../android/file-picker.js";
import { formatDuration, inspectAudio, parseTimeOffset } from "../music-mux.js";
import { parseManualRecipients } from "../cli-options.js";
import { audienceIndicator, resolveStatusRecipients } from "../status-audience.js";
import { formatMediaInfo } from "../status-media.js";
import { errorMessage } from "../logger.js";

export function uploadOptions(media, draft) {
  return { uploadPath: media.file, caption: draft.caption, recipients: draft.recipients,
    musicPath: draft.music?.file, musicStart: draft.music?.start ?? 0, musicEnd: draft.music?.end };
}

export async function uploadScreen(ui, client, { pickMedia = withPickedMedia } = {}) {
  const draft = { caption: "", recipients: [], recipientInput: "", music: null };
  let changeMedia = true;
  let musicDirectory;
  try {
  while (changeMedia && !ui.closed) {
    changeMedia = false;
    await ui.busy("Choose media · Android file picker", (signal) => pickMedia(undefined, async (media) => {
      const mediaInfo = [formatMediaInfo(media), `File: ${media.filename}`];
      draft.caption = (await ui.editCaption(draft.caption, "Add caption", mediaInfo)).value;
      while (!ui.closed) {
        const state = client.getState();
        const indicator = audienceIndicator(state.privacy, state);
        let recipients, audienceError;
        try { recipients = resolveStatusRecipients({ manualRecipients: draft.recipients, statusPrivacy: state.privacy }); }
        catch (error) { audienceError = error.message; }
        const lines = [
          formatMediaInfo(media),
          `File: ${media.filename}`,
          ...(!media.originalNameAvailable ? ["Temporary copy name; provider filename unavailable."] : []),
          `Audience: ${recipients ? `${recipients.length} recipients + sender` : "Not ready"}`,
          `Source: ${draft.recipients.length ? "MANUAL OVERRIDE" : "Synchronized audience"}`,
          ...(draft.recipients.length ? [draft.recipientInput] : [indicator.mode, ...(indicator.warning ? ["! " + indicator.warning] : [])]),
          ...(audienceError ? [audienceError] : []),
          ...(draft.music ? [`Music: ${draft.music.filename} · ${formatDuration(draft.music.start)}-${formatDuration(draft.music.end ?? Math.min(draft.music.duration, draft.music.start + 60))} of ${formatDuration(draft.music.duration)}`] : []),
          "Caption:", draft.caption || "None",
          "Confirm upload?"
        ];
        const actions = ["Confirm Upload", "Edit Caption", "Clear Caption", "Skip Caption",
          draft.music ? "Change Music" : "Add Music",
          ...(draft.music ? ["Remove Music"] : []),
          "Manual Recipients", "Use Synced Audience", "Connect / Sync Audience", "Change Media", "Cancel"];
        const picked = await ui.menu("Upload confirmation", lines, actions);
        const action = picked === null ? null : actions[picked];
        if (action === null || action === "Cancel") return;
        if (action === "Edit Caption") draft.caption = (await ui.editCaption(draft.caption, "Edit caption", mediaInfo)).value;
        if (action === "Clear Caption" || action === "Skip Caption") draft.caption = "";
        if (action === "Remove Music") draft.music = null;
        if (action === "Add Music" || action === "Change Music") {
          try {
            await ui.busy("Choose music · Android file picker", (signal) => withPickedMedia(undefined, async (audio) => {
              const startResult = await ui.editText("0:00", { title: "Music start", label: "START (m:ss)", placeholder: "0:18",
                details: [`Track length ${formatDuration(audio.duration)}.`, "Start the music here, for example 0:18."] });
              let start;
              try { start = startResult.skipped ? 0 : parseTimeOffset(startResult.value) ?? 0; }
              catch (error) { await ui.message("Invalid music start", [error.message]); return; }
              if (start >= audio.duration) {
                await ui.message("Invalid music start", [`Start must be before the track ends (${formatDuration(audio.duration)}).`]);
                return;
              }
              const endResult = await ui.editText("", { title: "Music end", label: "END (m:ss)", placeholder: "1:00",
                details: [`Music starts at ${formatDuration(start)}.`, "End the music here, for example 1:00. Leave empty for the track end; Status keeps at most 60 seconds."] });
              let end;
              try { end = endResult.skipped ? undefined : parseTimeOffset(endResult.value); }
              catch (error) { await ui.message("Invalid music end", [error.message]); return; }
              if (end !== undefined && end <= start) {
                await ui.message("Invalid music end", [`End must be after ${formatDuration(start)}.`]);
                return;
              }
              musicDirectory ??= await mkdtemp(path.join(os.tmpdir(), "whatsapp-hd-music-"));
              const file = path.join(musicDirectory, "music" + audio.detectedExtension);
              await copyFile(audio.file, file);
              draft.music = { file, filename: audio.filename, duration: audio.duration, start, end };
            }, { signal: signal || ui.signal, inspect: inspectAudio }), { cancellable: true,
              lines: ["Choose a music file in Android, then wait for it to finish copying.", "After cancelling in Android, press Esc here to go back."] });
          } catch (error) {
            if (error.name !== "AbortError") await ui.message("Music not added", [error.message]);
          }
        }
        if (action === "Manual Recipients") {
          const result = await ui.editText(draft.recipientInput, { title: "Manual recipients", label: "RECIPIENT NUMBERS", placeholder: "62812…, 62813…", details: ["International numbers separated by commas.", "This overrides the synced audience for this upload only."] });
          if (!result.skipped) {
            try { const parsed = parseManualRecipients(result.value); draft.recipients = parsed; draft.recipientInput = result.value; }
            catch (error) { await ui.message("Invalid recipient", [error.message, "Use international numbers separated by commas."]); }
          }
        }
        if (action === "Use Synced Audience") { draft.recipients = []; draft.recipientInput = ""; }
        if (action === "Connect / Sync Audience") {
          try { await ui.busy("Connect / Sync Audience", () => client.syncAudience()); }
          catch (error) { await ui.message("Synchronization failed", [error.message]); }
        }
        if (action === "Change Media") { changeMedia = true; return; }
        if (action === "Confirm Upload") {
          if (!recipients) { await ui.message("Audience required", [audienceError, "Sync the audience or enter an explicit manual override."]); continue; }
          // Freeze the reviewed list. Do not silently change the confirmed audience
          // if a settings event arrives while the upload connects.
          const options = uploadOptions(media, { ...draft, recipients });
          try {
            await ui.busy(draft.music ? "Adding music + uploading Status" : "Uploading Status", () => client.upload(options));
          } catch (error) {
            await ui.message("Failed", [`Error: ${errorMessage(error)}`]);
            return;
          }
          await ui.message("Successful", ["Upload request sent."]);
          return;
        }
      }
    }, { signal: signal || ui.signal }), { cancellable: true, lines: ["Choose a file in Android, then wait for it to finish copying.", "After cancelling in Android, press Esc here to go back."] });
  }
  } finally {
    if (musicDirectory) await rm(musicDirectory, { recursive: true, force: true });
  }
}
