// Fix a FIT file locally without uploading, e.g. to check the output.
//
//   npm run fix -- ride.fit          → ride_fixed.fit
//
// Uses GARMIN_PRODUCT / GARMIN_SERIAL if set, otherwise the values below.

import { readFile, writeFile } from "node:fs/promises";
import { fixFitFile } from "../src/fitfix.ts";

const device = {
  product: Number(process.env.GARMIN_PRODUCT) || 4536, // fenix 8
  serialNumber: Number(process.env.GARMIN_SERIAL) || 3509955063,
};

for (const path of process.argv.slice(2)) {
  const out = path.replace(/\.fit$/i, "") + "_fixed.fit";
  console.log(path);
  const fixed = fixFitFile(new Uint8Array(await readFile(path)), device, (s) => console.log("  " + s));
  await writeFile(out, fixed);
  console.log(`  ✓ wrote ${out}\n`);
}
