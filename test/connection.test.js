// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createWhatsAppClient, fetchLatestVersion } from "../src/whatsapp-client.js";
import { initializeStorage } from "../src/storage/paths.js";
import { temporary } from "./helpers.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
async function setup(t, { question = async () => "081234567890", registered = false, fetchVersion } = {}) {
  const paths = await initializeStorage({ env: { WA_DATA_DIR: await temporary(t) }, legacyDirs: [] });
  const events = new EventEmitter(), sockets = [], socketOptions = [], reports = [];
  const silent = Object.fromEntries(["info", "warn", "error", "success"].map((level) => [level, (message) => reports.push({ level, message })]));
  const client = await createWhatsAppClient({ paths, question, report: silent, dependencies: {
    connectTimeout: 100, reconnectDelay: 10,
    ...(fetchVersion ? { fetchVersion } : {}),
    useMultiFileAuthState: async () => ({ state: { creds: { registered }, keys: { set: async () => {} } }, saveCreds: async () => {} }),
    makeWASocket: (options) => {
      socketOptions.push(options);
      const socket = { ev: new EventEmitter(), requested: [], ended: false,
        requestPairingCode: async (number) => { socket.requested.push(number); return "ABCD1234"; },
        end: () => { socket.ended = true; } };
      sockets.push(socket); events.emit("socket", socket); return socket;
    }
  } });
  t.after(() => client.stop());
  return { client, events, sockets, socketOptions, paths, reports };
}

test("phone entry uses no socket or timeout; pairing waits for the ready event", async (t) => {
  const answer = deferred(), asked = deferred();
  const h = await setup(t, { question: () => { asked.resolve(); return answer.promise; } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = h.client.connect();
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  await asked.promise;
  t.mock.timers.tick(1000); await Promise.resolve();
  assert.equal(settled, false); assert.equal(h.sockets.length, 0);
  const created = once(h.events, "socket"); answer.resolve("081234567890");
  const [socket] = await created;
  assert.deepEqual(socket.requested, []);
  socket.ev.emit("connection.update", { qr: "handshake-ready" });
  await Promise.resolve();
  assert.deepEqual(socket.requested, ["6281234567890"]);
  assert.equal(h.client.getState().pairingCode, "ABCD1234");
  socket.ev.emit("connection.update", { qr: "refreshed" });
  assert.equal(socket.requested.length, 1);
  socket.ev.emit("connection.update", { connection: "open" });
  await pending; assert.equal(h.client.getState().pairingCode, null);
});

test("a closed pairing socket retries without another phone prompt or a stale code", async (t) => {
  let questions = 0;
  const h = await setup(t, { question: async () => { questions++; return "081234567890"; } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = once(h.events, "socket"), pending = h.client.connect();
  const [socket] = await first;
  socket.ev.emit("connection.update", { qr: "ready" }); await Promise.resolve();
  assert.equal(h.client.getState().pairingCode, "ABCD1234");
  await Promise.resolve();
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Error("network interrupted") } });
  assert.equal(h.client.getState().pairingCode, null);
  const next = once(h.events, "socket"); t.mock.timers.tick(10);
  const [retry] = await next;
  retry.ev.emit("connection.update", { qr: "ready" }); await Promise.resolve();
  assert.deepEqual(retry.requested, ["6281234567890"]); assert.equal(questions, 1);
  retry.ev.emit("connection.update", { connection: "open" }); await pending;
});

test("certificate rejection fails immediately and preserves existing auth files", async (t) => {
  const h = await setup(t, { registered: true });
  const creds = path.join(h.paths.authDir, "creds.json"); await writeFile(creds, "saved session");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const created = once(h.events, "socket"), pending = h.client.connect();
  const rejected = assert.rejects(pending, /noise certificate signature invalid/);
  const [socket] = await created;
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: Object.assign(new Error("noise certificate signature invalid"), { output: { statusCode: 400 } }) } });
  await rejected; t.mock.timers.tick(1000); await Promise.resolve();
  assert.equal(h.sockets.length, 1); assert.equal(await readFile(creds, "utf8"), "saved session");
});

test("connection timeout retains the actual disconnect reason", async (t) => {
  const h = await setup(t, { registered: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const created = once(h.events, "socket"), pending = h.client.connect();
  const rejected = assert.rejects(pending, /Last connection error: network interrupted/);
  const [socket] = await created;
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Error("network interrupted") } });
  t.mock.timers.tick(100); await rejected;
});

test("exiting during phone input never starts a connection", async (t) => {
  const answer = deferred(), asked = deferred();
  const h = await setup(t, { question: () => { asked.resolve(); return answer.promise; } });
  const pending = h.client.connect(), rejected = assert.rejects(pending, /Connection closed/);
  await asked.promise; await h.client.stop(); await rejected;
  answer.resolve("081234567890"); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.sockets.length, 0);
});

test("fetchLatestVersion prefers WhatsApp Web and falls back to Baileys when unavailable", async () => {
  const primary = await fetchLatestVersion({
    fetchWaWeb: async () => ({ version: [2, 3000, 1057705019], isLatest: true }),
    fetchBaileys: async () => { throw new Error("should not be called"); }
  });
  assert.deepEqual(primary, { version: [2, 3000, 1057705019], isLatest: true });

  const fallback = await fetchLatestVersion({
    fetchWaWeb: async () => ({ version: [2, 3000, 1], isLatest: false, error: new Error("sw.js unavailable") }),
    fetchBaileys: async () => ({ version: [2, 3000, 1057620564], isLatest: true })
  });
  assert.deepEqual(fallback, { version: [2, 3000, 1057620564], isLatest: true });

  const failed = await fetchLatestVersion({
    fetchWaWeb: async () => ({ version: [2, 3000, 1], isLatest: false, error: new Error("offline") }),
    fetchBaileys: async () => { throw new Error("github unreachable"); }
  });
  assert.equal(failed.version, undefined);
  assert.equal(failed.isLatest, false);
  assert.match(failed.error.message, /github unreachable/);
});

test("client passes resolved version, reuses it on restart, and stops looping on persistent 405", async (t) => {
  let fetches = 0;
  const h = await setup(t, {
    registered: true,
    fetchVersion: async () => {
      fetches++;
      return fetches === 1
        ? { version: [2, 3000, 1043857760], isLatest: false, error: new Error("temporary failure") }
        : { version: [2, 3000, 1057705019], isLatest: true };
    }
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = once(h.events, "socket"), pending = h.client.connect();
  const [s1] = await first;
  assert.equal(h.socketOptions[0].version, undefined);
  s1.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: Object.assign(new Error("Connection Failure"), { output: { statusCode: 405 } }) } });
  const second = once(h.events, "socket");
  t.mock.timers.tick(10);
  const [s2] = await second;
  assert.deepEqual(h.socketOptions[1].version, [2, 3000, 1057705019]);
  assert.equal(fetches, 2);
  s2.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: Object.assign(new Error("Connection Failure"), { output: { statusCode: 405 } }) } });
  await assert.rejects(pending, /405.*Connection Failure/);
  t.mock.timers.tick(100);
  assert.equal(h.sockets.length, 2);
});

test("client reuses resolved version across 515 restartRequired reconnects", async (t) => {
  let fetches = 0;
  const h = await setup(t, {
    registered: true,
    fetchVersion: async () => ({ version: [2, 3000, 1057705019 + fetches++], isLatest: true })
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = once(h.events, "socket"), pending = h.client.connect();
  const [s1] = await first;
  assert.deepEqual(h.socketOptions[0].version, [2, 3000, 1057705019]);
  s1.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: Object.assign(new Error("restart required"), { output: { statusCode: 515 } }) } });
  const second = once(h.events, "socket");
  t.mock.timers.tick(10);
  const [s2] = await second;
  assert.deepEqual(h.socketOptions[1].version, [2, 3000, 1057705019]);
  assert.equal(fetches, 1);
  s2.ev.emit("connection.update", { connection: "open" });
  await pending;
});
