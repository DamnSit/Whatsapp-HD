// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, useMultiFileAuthState } from "@whiskeysockets/baileys";
import pino from "pino";
import path from "node:path";
import { log, errorMessage } from "./logger.js";
import { loadStatusAudience, parseStatusPrivacy, resolveStatusRecipients, saveStatusAudience } from "./status-audience.js";
import { normalizePhoneNumber, PAIRING_HINT } from "./cli-options.js";
import { publishStatus } from "./status-publisher.js";
import { exists, initializeStorage, privateDirectory } from "./storage/paths.js";
import { logoutAccount, removeLoggedOutData } from "./account/logout.js";
import { installSignatureVerification, makeVerifiedSignalRepository } from "./security/signatures.js";

function isConfirmedLoggedOut(lastDisconnect) {
  const error = lastDisconnect?.error;
  const status = error?.output?.statusCode;
  return status === DisconnectReason.loggedOut
    || error?.data?.tag === "device_removed"
    || error?.data?.reason === "401";
}

function isValidVersion(version) {
  return Array.isArray(version) && version.length === 3 && version.every((part) => Number.isInteger(part) && part > 0);
}

export async function fetchLatestVersion({ signal, fetchWaWeb = fetchLatestWaWebVersion, fetchBaileys = fetchLatestBaileysVersion } = {}) {
  let lastError;
  for (const fetcher of [fetchWaWeb, fetchBaileys]) {
    if (signal?.aborted) break;
    try {
      const result = await fetcher({ signal });
      if (result?.isLatest && isValidVersion(result.version)) {
        return { version: [...result.version], isLatest: true };
      }
      if (result?.error) lastError = result.error;
    } catch (error) {
      lastError = error;
    }
  }
  return { version: undefined, isLatest: false, error: lastError };
}

export async function createWhatsAppClient({ paths, options = {}, question,
  onState = () => {}, report = log, dependencies = {} } = {}) {
  installSignatureVerification();
  paths ||= await initializeStorage();
  const makeSocket = dependencies.makeWASocket || makeWASocket;
  const authState = dependencies.useMultiFileAuthState || useMultiFileAuthState;
  const publish = dependencies.publishStatus || publishStatus;
  const resolveVersion = dependencies.fetchVersion || (dependencies.makeWASocket ? undefined : fetchLatestVersion);
  const logger = dependencies.logger || pino({ level: options.trace ? "trace" : "silent" });
  let socket, handlers, reconnectTimer, starting, connecting, resolveConnection, rejectConnection, connectTimer, versionAbort;
  let stopped = false, intentionalLogout = false, remoteLoggedOut = false, allowAutoRepair = true, confirmedLoggedOutOnConnect = false;
  let logoutPromise, syncPromise, uploadPromise, remoteLogoutSync;
  let generation = 0, privacyRevision = 0, rejected405Count = 0;
  let pairingNumber, lastConnectionError, cachedVersion;
  let writes = Promise.resolve();
  let logoutEvent;
  let logoutCompleted = false;
  const state = { connection: "Disconnected", session: await exists(path.join(paths.authDir, "creds.json")) ? "Saved session" : "Pairing required", account: null, pairingCode: null, privacy: null, fresh: false, sync: "Not synchronized", warning: "" };
  try { state.privacy = await loadStatusAudience(paths.audienceFile); }
  catch (error) { state.warning = "Cache unavailable: " + errorMessage(error); }
  if (state.privacy) state.sync = "Cached — refresh required";
  function emit(patch = {}) { Object.assign(state, patch); onState({ ...state }); }
  function failConnection(error) {
    clearTimeout(connectTimer);
    connectTimer = undefined;
    rejectConnection?.(error);
    connecting = resolveConnection = rejectConnection = undefined;
  }
  function armConnectionTimeout() {
    if (!connecting || connectTimer) return;
    connectTimer = setTimeout(() => {
      const detail = lastConnectionError ? " Last connection error: " + errorMessage(lastConnectionError) : "";
      failConnection(new Error("Connection timed out. Check your network and retry Connect." + detail));
      void closeLocal().then(() => emit({ connection: "Disconnected" }));
    }, dependencies.connectTimeout ?? 180000);
  }
  function enqueueWrite(operation) {
    writes = writes.then(operation).catch((error) => {
      emit({ warning: "Cannot save application data: " + errorMessage(error) });
      report.error(state.warning);
    });
    return writes;
  }
  function detach() {
    if (socket && handlers) for (const [event, handler] of Object.entries(handlers)) socket.ev.off(event, handler);
    handlers = undefined;
  }
  async function quiesceSocket() {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    versionAbort?.abort(new Error("Connection closed."));
    versionAbort = undefined;
    generation++;
    detach();
    try { socket?.end?.(new Error("Local application stopped")); } catch { /* best effort */ }
    socket = undefined;
    emit({ pairingCode: null });
    await writes;
  }
  async function closeLocal() {
    failConnection(new Error("Connection closed."));
    await quiesceSocket();
  }
  async function handleRemoteLogout({ wasRegistered } = {}) {
    if (remoteLogoutSync) return remoteLogoutSync;
    remoteLogoutSync = (async () => {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      clearTimeout(connectTimer);
      connectTimer = undefined;
      confirmedLoggedOutOnConnect = true;
      remoteLoggedOut = true;
      logoutEvent?.();
      await quiesceSocket();
      await removeLoggedOutData(paths);
      remoteLoggedOut = false;
      pairingNumber = undefined;
      cachedVersion = undefined;
      rejected405Count = 0;
      const notice = "WhatsApp session expired or was unlinked. Pair again.";
      emit({
        connection: "Disconnected",
        session: "Pairing required",
        account: null,
        privacy: null,
        fresh: false,
        sync: "Not synchronized",
        pairingCode: null,
        warning: notice
      });
      if (stopped || intentionalLogout) return;
      if (connecting && allowAutoRepair && wasRegistered && question) {
        report.warn("WhatsApp session expired or was unlinked. Starting pairing from scratch…");
        await starting?.catch(() => {});
        if (stopped || intentionalLogout) return;
        await startSocket();
        return;
      }
      report.warn(notice);
      failConnection(new Error(notice));
    })().catch((error) => {
      failConnection(error);
      report.error(errorMessage(error));
    }).finally(() => {
      remoteLogoutSync = undefined;
    });
    return remoteLogoutSync;
  }
  async function startSocket() {
    if (starting || stopped || intentionalLogout) return;
    starting = (async () => {
      detach();
      const current = ++generation;
      await privateDirectory(paths.authDir);
      const { state: auth, saveCreds } = await authState(paths.authDir);
      if (stopped || intentionalLogout || current !== generation) return;
      const wasRegistered = Boolean(auth.creds?.registered);
      if (!wasRegistered && !pairingNumber) {
        if (!question) throw new Error("Pairing requires an interactive phone-number prompt.");
        report.info(PAIRING_HINT);
        emit({ connection: "Pairing", warning: "" });
        pairingNumber = normalizePhoneNumber(await question("WhatsApp number (international format / 0812…):"));
        if (stopped || intentionalLogout || current !== generation) return;
      }
      armConnectionTimeout();
      emit({ connection: "Connecting" });
      report.info("Connecting to WhatsApp…");
      let usedFreshVersion = false;
      if (!cachedVersion && resolveVersion) {
        const controller = new AbortController();
        versionAbort = controller;
        const timer = setTimeout(() => controller.abort(new Error("Version lookup timed out")), dependencies.versionTimeout ?? 10000);
        timer.unref?.();
        try {
          const resolved = await resolveVersion({ signal: controller.signal });
          if (stopped || intentionalLogout || current !== generation) return;
          const candidate = Array.isArray(resolved) ? resolved : resolved?.version;
          const fresh = Array.isArray(resolved) ? true : resolved?.isLatest !== false;
          if (fresh && isValidVersion(candidate)) {
            cachedVersion = [...candidate];
            usedFreshVersion = true;
          } else if (resolved?.error) {
            report.warn("Could not fetch latest WhatsApp Web version: " + errorMessage(resolved.error));
          }
        } catch (error) {
          if (stopped || intentionalLogout || current !== generation) return;
          report.warn("Could not fetch latest WhatsApp Web version: " + errorMessage(error));
        } finally {
          clearTimeout(timer);
          if (versionAbort === controller) versionAbort = undefined;
        }
      }
      const writeKeys = auth.keys?.set?.bind(auth.keys);
      if (writeKeys) auth.keys.set = (data) => {
        if (stopped || intentionalLogout || current !== generation) return Promise.resolve();
        return enqueueWrite(() => writeKeys(data));
      };
      const active = makeSocket({ auth, logger, makeSignalRepository: makeVerifiedSignalRepository, markOnlineOnConnect: false, connectTimeoutMs: 60000, defaultQueryTimeoutMs: 60000, ...(cachedVersion ? { version: [...cachedVersion] } : {}) });
      socket = active;
      const live = () => !stopped && current === generation;
      let pairingRequested = false;
      handlers = {
        "creds.update": () => { if (live() && !intentionalLogout) void enqueueWrite(saveCreds); },
        "settings.update": (update) => {
          if (!live() || intentionalLogout || update?.setting !== "statusPrivacy") return;
          const parsed = parseStatusPrivacy(update.value);
          if (!parsed) {
            emit({ privacy: null, fresh: false, sync: "Sync required", warning: "Unrecognized privacy mode; previous cache is not used." });
            return;
          }
          const privacy = { ...parsed.privacy, invalidCount: parsed.invalidCount, updatedAt: new Date().toISOString() };
          privacyRevision++;
          emit({ privacy, fresh: true, sync: "Synchronized", warning: "" });
          void enqueueWrite(() => saveStatusAudience(paths.audienceFile, privacy));
          report.info(`Status audience synchronized: ${privacy.userJid.length} unique recipient JIDs; ${privacy.invalidCount} invalid ignored.`);
        },
        "connection.update": ({ connection, lastDisconnect, qr }) => {
          if (!live()) return;
          if (qr) rejected405Count = 0;
          if (qr && !auth.creds.registered && !pairingRequested && !intentionalLogout) {
            pairingRequested = true;
            report.info("Connection ready. Requesting pairing code…");
            void (async () => {
              const code = await active.requestPairingCode(pairingNumber);
              if (live() && !intentionalLogout) {
                emit({ pairingCode: code });
                report.success("Pairing code: " + code + " — WhatsApp → Linked devices → Link with phone number");
                report.info("Enter the code in WhatsApp. Keep Termux open in split-screen while pairing.");
              }
            })().catch(async (error) => {
              if (!live() || intentionalLogout) return;
              failConnection(error);
              await closeLocal();
              emit({ connection: "Disconnected" });
            });
          }
          if (connection === "connecting") emit({ connection: "Connecting" });
          if (connection === "open") {
            rejected405Count = 0;
            emit({ connection: "Connected", session: "Linked", account: active.user?.id || null, pairingCode: null });
            clearTimeout(connectTimer);
            connectTimer = undefined;
            lastConnectionError = undefined;
            resolveConnection?.();
            connecting = resolveConnection = rejectConnection = undefined;
            report.success("WhatsApp connected.");
          }
          if (connection !== "close") return;
          const status = lastDisconnect?.error?.output?.statusCode;
          lastConnectionError = lastDisconnect?.error;
          emit({ connection: "Disconnected", pairingCode: null, fresh: false, sync: state.privacy ? "Cached — connection closed" : "Not synchronized" });
          if (isConfirmedLoggedOut(lastDisconnect)) {
            if (intentionalLogout) {
              remoteLoggedOut = true;
              emit({ session: "Logged out remotely" });
              logoutEvent?.();
              failConnection(new Error("WhatsApp session is logged out. Pair again through Linked devices."));
              return;
            }
            void handleRemoteLogout({ wasRegistered });
            return;
          }
          if ([400, DisconnectReason.forbidden, DisconnectReason.multideviceMismatch, DisconnectReason.connectionReplaced, DisconnectReason.badSession].includes(status)) {
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
            const failure = new Error("WhatsApp rejected the connection: " + errorMessage(lastConnectionError));
            failConnection(failure);
            report.error(failure.message);
            return;
          }
          if (status === 405) {
            cachedVersion = undefined;
            rejected405Count += 1;
            if (usedFreshVersion || rejected405Count >= 2 || !resolveVersion) {
              clearTimeout(reconnectTimer);
              reconnectTimer = undefined;
              const failure = new Error("WhatsApp rejected the connection (405): " + errorMessage(lastConnectionError));
              failConnection(failure);
              report.error(failure.message);
              return;
            }
          }
          if (!intentionalLogout && !stopped && !reconnectTimer) {
            report.warn("Connection interrupted: " + errorMessage(lastDisconnect?.error || "Reconnecting…"));
            reconnectTimer = setTimeout(() => {
              reconnectTimer = undefined;
              void startSocket().catch((error) => { failConnection(error); report.error(errorMessage(error)); });
            }, dependencies.reconnectDelay ?? 3000);
          }
        }
      };
      for (const [event, handler] of Object.entries(handlers)) active.ev.on(event, handler);
      if (auth.creds.registered) report.info("Saved session found.");
    })();
    try { await starting; } finally { starting = undefined; }
  }
  function connectInternal({ autoRepair = true } = {}) {
    if (stopped) return Promise.reject(new Error("Application has stopped."));
    if (intentionalLogout) return Promise.reject(new Error("Logout is in progress."));
    if (state.connection === "Connected") return Promise.resolve();
    if (connecting) return connecting;
    if (remoteLoggedOut) return Promise.reject(new Error("Session logged out. Use Account Management → Logout to clear this confirmed logged-out session, then pair again."));
    allowAutoRepair = autoRepair;
    confirmedLoggedOutOnConnect = false;
    logoutCompleted = false;
    pairingNumber = undefined;
    lastConnectionError = undefined;
    cachedVersion = undefined;
    rejected405Count = 0;
    connecting = new Promise((resolve, reject) => { resolveConnection = resolve; rejectConnection = reject; });
    const result = connecting;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    emit({ connection: "Connecting" });
    void startSocket().catch(async (error) => { failConnection(error); await closeLocal(); emit({ connection: "Disconnected" }); });
    return result;
  }
  function connect() {
    return connectInternal({ autoRepair: true });
  }
  function syncAudience() {
    if (syncPromise) return syncPromise;
    syncPromise = (async () => {
      await connect();
      const revision = privacyRevision;
      const active = socket;
      emit({ sync: "Synchronizing…", fresh: false, warning: "" });
      report.info("WhatsApp connected. Synchronizing Status audience…");
      try {
        if (typeof active.resyncAppState !== "function") throw new Error("Baileys does not provide resyncAppState.");
        await active.resyncAppState(["regular_high"], false);
        await writes;
        if (active !== socket || intentionalLogout || stopped) throw new Error("Connection changed during synchronization.");
        if (privacyRevision === revision) emit({ fresh: false, sync: "No new privacy record", warning: 'No fresh Status privacy record received. Save "Only share with…" in WhatsApp and sync again.' });
        if (state.warning) report.warn(state.warning);
        return state.privacy;
      } catch (error) {
        emit({ fresh: false, sync: "Synchronization failed", warning: errorMessage(error) });
        throw error;
      }
    })().finally(() => { syncPromise = undefined; });
    return syncPromise;
  }
  function upload(options) {
    if (uploadPromise) return Promise.reject(new Error("An upload is already in progress."));
    uploadPromise = (async () => {
      await connect();
      const recipients = resolveStatusRecipients({ manualRecipients: options.recipients, statusPrivacy: state.privacy });
      return publish(socket, { uploadPath: options.uploadPath, caption: options.caption, statusRecipients: recipients, ...(options.musicPath ? { musicPath: options.musicPath, musicStart: options.musicStart, musicEnd: options.musicEnd } : {}) });
    })().finally(() => { uploadPromise = undefined; });
    return uploadPromise;
  }
  function logout() {
    if (logoutPromise) return logoutPromise;
    if (logoutCompleted) return Promise.resolve();
    if (uploadPromise) return Promise.reject(new Error("Wait for the upload before logging out."));
    logoutPromise = (async () => {
      const hasSavedCreds = await exists(path.join(paths.authDir, "creds.json"));
      let alreadyUnlinked = remoteLoggedOut || (!socket && !hasSavedCreds);
      if (!alreadyUnlinked) {
        try {
          await connectInternal({ autoRepair: false });
        } catch (error) {
          if (!confirmedLoggedOutOnConnect && !remoteLoggedOut) throw error;
          alreadyUnlinked = true;
        }
      }
      if (remoteLogoutSync) await remoteLogoutSync;
      intentionalLogout = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      emit({ connection: "Logging out…" });
      try {
        await logoutAccount({ paths, remoteLogout: async () => {
          if (alreadyUnlinked || remoteLoggedOut) return;
          const confirmed = new Promise((resolve) => { logoutEvent = resolve; });
          try { await Promise.race([socket.logout(), confirmed]); }
          catch (error) { if (!remoteLoggedOut) throw error; }
          remoteLoggedOut = true;
        }, quiesce: closeLocal });
        remoteLoggedOut = false;
        logoutCompleted = true;
        emit({ connection: "Disconnected", session: "Pairing required", account: null, privacy: null, fresh: false, sync: "Not synchronized", warning: "" });
      } catch (error) {
        await closeLocal();
        emit({ connection: "Disconnected", fresh: false, warning: "Logout incomplete. Local data was preserved unless remote logout succeeded: " + errorMessage(error) });
        throw error;
      } finally { intentionalLogout = false; logoutEvent = undefined; }
    })().finally(() => { logoutPromise = undefined; });
    return logoutPromise;
  }
  async function stop() {
    stopped = true;
    await closeLocal();
    if (remoteLogoutSync) await remoteLogoutSync.catch(() => {});
    if (uploadPromise) await uploadPromise.catch(() => {});
    emit({ connection: "Disconnected", fresh: false });
  }
  emit();
  return { paths, getState: () => ({ ...state }), connect, syncAudience, upload, logout, stop };
}

export async function runWhatsAppClient({ options, readline, onClient = () => {} }) {
  let connected = false;
  let client;
  client = await createWhatsAppClient({
    options,
    question: (prompt) => readline.question(prompt + " "),
    onState: (state) => {
      if (options.connectOnly && connected && state.session === "Pairing required" && state.connection === "Disconnected") {
        readline.close();
        void client?.stop().catch(() => {});
      }
    }
  });
  onClient(client);
  try {
    await client.connect();
    connected = true;
    await client.syncAudience();
    const state = client.getState();
    log.info(`Audience: ${state.sync}`);
    if (state.warning) log.warn(state.warning);
    if (options.uploadPath) await client.upload(options);
    if (options.syncAudienceOnly || options.uploadPath) { await client.stop(); readline.close(); }
  } catch (error) { await client.stop(); readline.close(); throw error; }
  return () => client.stop();
}
