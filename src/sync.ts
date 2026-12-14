// Daily MyWhoosh → Garmin Connect sync. Does what the desktop app's
// "Fetch Activities (last 10 days)" + "Upload All to Garmin" buttons do.
//
// Env:
//   MYWHOOSH_EMAIL, MYWHOOSH_PASSWORD   MyWhoosh login
//   GARMIN_TOKEN                        JSON from `npm run garmin-login`
//   GARMIN_PRODUCT, GARMIN_SERIAL       device to show the ride as recorded on
//   LOOKBACK_DAYS                       default 10
//   STATE_FILE                          default state/synced.json
//   DRY_RUN=1                           fix files into out/ but don't upload

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as mw from "./mywhoosh.ts";
import * as garmin from "./garmin.ts";
import { describeError, fixFitFile, type Device } from "./fitfix.ts";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

function deviceFromEnv(): Device {
  const product = Number(required("GARMIN_PRODUCT"));
  const serialNumber = Number(required("GARMIN_SERIAL"));
  if (!Number.isInteger(product) || !Number.isInteger(serialNumber)) {
    throw new Error("GARMIN_PRODUCT and GARMIN_SERIAL must be whole numbers");
  }
  return { product, serialNumber };
}

async function loadState(path: string): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
}

async function saveState(path: string, state: Record<string, string>) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2) + "\n");
}

const sleep = (secs: number) => new Promise((r) => setTimeout(r, secs * 1000));

/** Runs `fn`, waiting and retrying when Garmin says it's rate limited. */
async function withRateLimitRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  // Overridable for tests
  const waits = (process.env.GARMIN_RETRY_WAITS ?? "30,90").split(",").map(Number);
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof garmin.RateLimitedError) || attempt >= waits.length) throw e;
      const wait = Math.min(e.retryAfterSecs ?? waits[attempt], 300);
      console.log(`  ${what}: Garmin rate limited, retrying in ${wait}s…`);
      await sleep(wait);
    }
  }
}

/**
 * Garmin tokens. The GARMIN_TOKEN secret is the starting point; each refresh
 * usually issues a new refresh token, which is kept in the run's saved state so
 * the next day's run uses the newest one. Logging in again changes the secret,
 * and the saved state is then ignored in favour of it.
 */
class GarminSession {
  private token: garmin.GarminToken;
  private readonly seed: string;

  constructor(
    secret: garmin.GarminToken,
    private readonly tokenPath: string,
    saved?: { seed?: string; token?: garmin.GarminToken },
  ) {
    this.seed = createHash("sha256").update(secret.refresh_token).digest("hex");
    this.token = saved?.seed === this.seed && saved.token ? saved.token : secret;
  }

  private async save() {
    await mkdir(dirname(this.tokenPath), { recursive: true });
    await writeFile(this.tokenPath, JSON.stringify({ seed: this.seed, token: this.token }) + "\n");
  }

  private async refresh() {
    this.token = await withRateLimitRetry("token refresh", () => garmin.refreshToken(this.token));
    await this.save(); // straight away, so a later failure can't lose the new refresh token
  }

  async upload(fit: Uint8Array, filename: string) {
    if (garmin.expiresSoon(this.token)) await this.refresh();
    let res = await withRateLimitRetry("upload", async () => {
      const r = await garmin.uploadFIT(this.token, fit, filename);
      if (r.status === 429) throw new garmin.RateLimitedError("upload rate limited", r.retryAfterSecs);
      return r;
    });
    if (res.status === 401) {
      console.log("  token rejected, refreshing…");
      await this.refresh();
      res = await garmin.uploadFIT(this.token, fit, filename);
    }
    garmin.checkUploadResult(res.status, res.body);
  }
}

async function main() {
  const dryRun = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
  const days = Number(process.env.LOOKBACK_DAYS) || 10;
  const statePath = process.env.STATE_FILE || "state/synced.json";
  const device = deviceFromEnv();

  const state = await loadState(statePath);
  await saveState(statePath, state); // make sure the cache step always has something to save

  console.log("Logging in to MyWhoosh…");
  const session = await mw.login(required("MYWHOOSH_EMAIL"), required("MYWHOOSH_PASSWORD"));
  console.log(`Fetching activities (last ${days} days)…`);
  const activities = await mw.getRecentActivities(session.accessToken, days);
  console.log(`✓ Found ${activities.length} activities${dryRun ? " (dry run: nothing will be uploaded)" : ""}`);

  let g: GarminSession | undefined;
  if (!dryRun) {
    let secret: garmin.GarminToken;
    try {
      secret = JSON.parse(required("GARMIN_TOKEN"));
      if (!secret.refresh_token || !secret.client_id) throw new Error("not a token from this version of garmin-login");
    } catch (e) {
      throw new Error(`GARMIN_TOKEN is missing or invalid — run \`npm run garmin-login\` (${(e as Error).message})`);
    }
    const tokenPath = join(dirname(statePath), "garmin-token.json");
    let saved;
    try {
      saved = JSON.parse(await readFile(tokenPath, "utf8"));
    } catch {
      saved = undefined;
    }
    g = new GarminSession(secret, tokenPath, saved);
  }

  let uploaded = 0;
  let failed = 0;

  // Oldest first so Garmin processes rides in the order they happened
  for (const act of [...activities].reverse()) {
    if (state[act.id] && !dryRun) continue;
    console.log(`\n${mw.describe(act)}`);
    let raw: Uint8Array | undefined;
    try {
      raw = await mw.downloadFitFile(session.accessToken, act.activityFileId || act.id);
      console.log(`  ✓ Downloaded ${raw.length} bytes`);
      const fixed = fixFitFile(raw, device, (s) => console.log("  " + s));

      if (dryRun) {
        await mkdir("out", { recursive: true });
        await writeFile(join("out", `mw_${act.id}_original.fit`), raw);
        await writeFile(join("out", `mw_${act.id}_fixed.fit`), fixed);
        console.log(`  ✓ Saved to out/ (not uploaded)`);
        continue;
      }

      try {
        await g!.upload(fixed, `mw_${act.id}.fit`);
        console.log("  ✓ Uploaded to Garmin Connect");
      } catch (e) {
        if (!(e instanceof garmin.DuplicateActivityError)) throw e;
        console.log("  ⚠ Already on Garmin (duplicate)");
      }
      state[act.id] = new Date().toISOString();
      await saveState(statePath, state);
      uploaded++;
    } catch (e) {
      failed++;
      console.log(`  ❌ ${describeError(e)}`);
      if (raw) {
        // Keep the original so it can be attached to the run and looked at
        await mkdir("out", { recursive: true });
        await writeFile(join("out", `mw_${act.id}_original.fit`), raw);
        console.log(`  Saved the original to out/ (attached to this run as fit-files)`);
      }
    }
  }

  console.log(`\n✓ Done — ${uploaded} uploaded, ${failed} failed`);
  if (failed) process.exitCode = 1; // fails the workflow run, so GitHub emails you
}

main().catch((e) => {
  console.error(`❌ ${(e as Error).message}`);
  process.exit(1);
});
