// Daily MyWhoosh → Garmin Connect sync. Does what the desktop app's
// "Fetch Activities (last 10 days)" + "Upload All to Garmin" buttons do.
//
// Env:
//   MYWHOOSH_EMAIL, MYWHOOSH_PASSWORD   MyWhoosh login
//   GARMIN_OAUTH1                       JSON from `npm run garmin-login` (lasts ~1 year)
//   GARMIN_PRODUCT, GARMIN_SERIAL       device to show the ride as recorded on
//   LOOKBACK_DAYS                       default 10
//   STATE_FILE                          default state/synced.json
//   DRY_RUN=1                           fix files into out/ but don't upload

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

class GarminSession {
  private oauth2?: garmin.OAuth2Token;
  constructor(private oauth1: garmin.OAuth1Token) {}

  private get domain() {
    return this.oauth1.domain || "garmin.com";
  }

  private async token(forceRefresh = false) {
    if (forceRefresh || !this.oauth2 || garmin.isExpired(this.oauth2)) {
      this.oauth2 = await garmin.refreshOAuth2(this.oauth1);
    }
    return this.oauth2;
  }

  /** Upload with one refresh-and-retry on 401, as UploadFIT does in Go. */
  async upload(fit: Uint8Array, filename: string) {
    let res = await garmin.uploadFIT(await this.token(), fit, filename, this.domain);
    if (res.status === 401) {
      console.log("  token rejected, refreshing…");
      res = await garmin.uploadFIT(await this.token(true), fit, filename, this.domain);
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
    let oauth1: garmin.OAuth1Token;
    try {
      oauth1 = JSON.parse(required("GARMIN_OAUTH1"));
    } catch (e) {
      throw new Error(`GARMIN_OAUTH1 is missing or not valid JSON — run \`npm run garmin-login\` (${(e as Error).message})`);
    }
    g = new GarminSession(oauth1);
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
