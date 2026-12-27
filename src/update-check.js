// SPDX-License-Identifier: GPL-3.0-only OR AGPL-3.0-only
// Copyright (C) 2026 XurXuo (DamnSit)

import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const PACKAGE_NAME = "whatsapp-hd";
export const REGISTRY_LATEST_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function isNewerVersion(latest, current) {
  const parse = (value) => String(value ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(latest), b = parse(current);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) > (b[index] || 0);
  }
  return false;
}

async function readCache(cacheFile) {
  try {
    const cache = JSON.parse(await readFile(cacheFile, "utf8"));
    if (typeof cache.latest === "string" && Number.isFinite(cache.checkedAt)) return cache;
  } catch { /* missing or malformed cache is just a cache miss */ }
  return null;
}

// Cached for 24h and silent offline, like Reconinstall's self-check: an
// update notice must never delay or break startup. WA_NO_UPDATE_CHECK=1
// opts out; WA_JUST_UPDATED=<version> suppresses the notice for the version
// a self-update just installed, so a stale registry answer cannot loop it.
export async function checkForUpdate({ currentVersion, cacheFile, fetchImpl = fetch,
  now = Date.now(), env = process.env, force = false } = {}) {
  if (env.WA_NO_UPDATE_CHECK === "1" || !currentVersion) return null;
  let latest = null;
  const cache = cacheFile && !force ? await readCache(cacheFile) : null;
  if (cache && now - cache.checkedAt < CACHE_TTL_MS) {
    latest = cache.latest;
  } else {
    try {
      const response = await fetchImpl(REGISTRY_LATEST_URL, { signal: AbortSignal.timeout(6000) });
      if (!response.ok) return null;
      const body = await response.json();
      if (typeof body.version !== "string") return null;
      latest = body.version;
      if (cacheFile) {
        await mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 }).catch(() => {});
        await writeFile(cacheFile, JSON.stringify({ checkedAt: now, latest }) + "\n", { mode: 0o600 }).catch(() => {});
      }
    } catch { return null; }
  }
  if (!latest || env.WA_JUST_UPDATED === latest) return { latest, updateAvailable: false };
  return { latest, updateAvailable: isNewerVersion(latest, currentVersion) };
}

export function runSelfUpdate({ spawnImpl = spawnSync, stdio = "inherit" } = {}) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnImpl(npm, ["install", "-g", `${PACKAGE_NAME}@latest`], { stdio });
  return result.status ?? 1;
}
