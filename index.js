#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { parseCliOptions, usageText } from "./src/cli-options.js";
import { installSensitiveConsoleFilter, log, errorMessage } from "./src/logger.js";
import { runWhatsAppClient } from "./src/whatsapp-client.js";
import { runTui } from "./src/tui/app.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { checkForUpdate, runSelfUpdate } from "./src/update-check.js";
import { resolveStoragePaths } from "./src/storage/paths.js";

installSensitiveConsoleFilter();
process.umask(0o077);

async function main() {
  const argv = process.argv.slice(2);
  const options = parseCliOptions(argv);

  if (options.help) {
    console.log(usageText());
    return;
  }

  if (options.version || options.selfUpdate) {
    const { version } = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
    const cacheFile = path.join(resolveStoragePaths().dataDir, "update-check.json");
    if (options.version) {
      console.log(`whatsapp-hd ${version}`);
      const update = await checkForUpdate({ currentVersion: version, cacheFile, force: true });
      if (update?.updateAvailable) {
        console.log(`whatsapp-hd ${update.latest} is available — update: whatsapp-hd --self-update`);
      }
      return;
    }
    const update = await checkForUpdate({ currentVersion: version, cacheFile, force: true });
    if (update && !update.updateAvailable) {
      console.log(`whatsapp-hd ${version} is up to date.`);
      return;
    }
    console.log(update ? `Updating whatsapp-hd ${version} → ${update.latest} via npm…` : "Updating whatsapp-hd via npm…");
    const status = runSelfUpdate();
    if (status !== 0) throw new Error(`Self-update failed (npm exit ${status}).`);
    console.log("✓ updated — run whatsapp-hd again.");
    return;
  }

  if (argv.length === 0) { await runTui(); return; }

  const terminal = readline.createInterface({ input: stdin, output: stdout });
  let client, shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    terminal.close();
    await client?.stop();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    await runWhatsAppClient({ options, readline: terminal, onClient: (value) => { client = value; if (shuttingDown) void value.stop(); } });
  } catch (error) {
    terminal.close();
    throw error;
  }
}

main().catch((error) => {
  log.error(errorMessage(error));
  process.exitCode = 1;
});
