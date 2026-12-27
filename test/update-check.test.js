// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkForUpdate, isNewerVersion, runSelfUpdate } from "../src/update-check.js";
import { parseCliOptions } from "../src/cli-options.js";
import { TerminalUI } from "../src/tui/app.js";
import { EventEmitter } from "node:events";

const registry = (version) => async () => ({ ok: true, json: async () => ({ version }) });

test("version comparison is numeric, not lexical", () => {
  assert.equal(isNewerVersion("1.0.10", "1.0.9"), true);
  assert.equal(isNewerVersion("1.0.7", "1.0.7"), false);
  assert.equal(isNewerVersion("1.0.6", "1.0.7"), false);
  assert.equal(isNewerVersion("2.0.0", "1.9.9"), true);
});

test("update check fetches once, caches for 24h, and stays silent offline", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-update-"));
  const cacheFile = path.join(dir, "update-check.json");
  let fetches = 0;
  const fetchImpl = async (...args) => { fetches++; return registry("1.0.8")(...args); };
  const first = await checkForUpdate({ currentVersion: "1.0.7", cacheFile, fetchImpl, now: 1000, env: {} });
  assert.deepEqual(first, { latest: "1.0.8", updateAvailable: true });
  const second = await checkForUpdate({ currentVersion: "1.0.7", cacheFile, fetchImpl, now: 2000, env: {} });
  assert.equal(second.updateAvailable, true);
  assert.equal(fetches, 1);
  assert.equal(JSON.parse(await readFile(cacheFile, "utf8")).latest, "1.0.8");

  const offline = await checkForUpdate({ currentVersion: "1.0.7", cacheFile: path.join(dir, "none.json"),
    fetchImpl: async () => { throw new Error("offline"); }, env: {} });
  assert.equal(offline, null);
  // Forced check ignores a fresh cache, so a release published after the
  // last check still appears; offline it falls back to that cache.
  const forced = await checkForUpdate({ currentVersion: "1.0.7", cacheFile, force: true,
    fetchImpl: registry("1.0.9"), now: 3000, env: {} });
  assert.equal(forced.latest, "1.0.9");
  const forcedOffline = await checkForUpdate({ currentVersion: "1.0.7", cacheFile, force: true,
    fetchImpl: async () => { throw new Error("offline"); }, now: 4000, env: {} });
  assert.equal(forcedOffline.latest, "1.0.9");
});

test("stale cache refetches; opt-out and just-updated suppress the notice", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-update-"));
  const cacheFile = path.join(dir, "update-check.json");
  await writeFile(cacheFile, JSON.stringify({ checkedAt: 0, latest: "1.0.7" }));
  const stale = await checkForUpdate({ currentVersion: "1.0.7", cacheFile,
    fetchImpl: registry("1.0.9"), now: 25 * 60 * 60 * 1000, env: {} });
  assert.equal(stale.latest, "1.0.9");

  assert.equal(await checkForUpdate({ currentVersion: "1.0.7", cacheFile,
    fetchImpl: registry("1.0.9"), env: { WA_NO_UPDATE_CHECK: "1" } }), null);
  const justUpdated = await checkForUpdate({ currentVersion: "1.0.9", cacheFile,
    fetchImpl: registry("1.0.9"), force: true, env: { WA_JUST_UPDATED: "1.0.9" } });
  assert.equal(justUpdated.updateAvailable, false);
});

test("self-update runs the global npm install for the latest release", () => {
  const calls = [];
  const status = runSelfUpdate({ spawnImpl: (command, args) => { calls.push([command, args]); return { status: 0 }; } });
  assert.equal(status, 0);
  assert.deepEqual(calls[0][1], ["install", "-g", "whatsapp-hd@latest"]);
});

test("CLI parses --self-update, self-update, and --version", () => {
  assert.equal(parseCliOptions(["--self-update"]).selfUpdate, true);
  assert.equal(parseCliOptions(["self-update"]).selfUpdate, true);
  assert.equal(parseCliOptions(["--version"]).version, true);
  assert.equal(parseCliOptions(["-v"]).version, true);
});

test("TUI shows the update badge and U requests the update", async () => {
  const input = new EventEmitter(), output = new EventEmitter();
  Object.assign(input, { isTTY: true, isRaw: false, isPaused: () => true, pause() {}, resume() {}, setRawMode(value) { this.isRaw = value; } });
  Object.assign(output, { isTTY: true, columns: 60, rows: 20, data: "", write(text) { this.data += text; } });
  const ui = new TerminalUI({ input, output, version: "1.0.7", animate: false });
  ui.start();
  try {
    ui.menu("Dashboard", ["Status"], ["Upload Media", "Exit"]);
    ui.handle({ name: "text", text: "u" });
    assert.equal(ui.closed, false);
    ui.setUpdate("1.0.8");
    const display = ui.renderer.previous.join("\n");
    assert.match(display, /v1\.0\.8 — press U/);
    assert.match(display, /U Update/);
    ui.handle({ name: "text", text: "u" });
    assert.equal(ui.updateRequested, true);
    assert.equal(ui.closed, true);
    await ui.stopPromise;
  } finally { ui.close(); }
});
