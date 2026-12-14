// Shows what's in one or more FIT files: device, sport, session/lap summary
// values, and which fields the per-second records carry. Use it to compare a
// MyWhoosh file with one from your watch, or before/after fixing.
//
//   npm run inspect -- ride.fit [other.fit ...]

import { readFile } from "node:fs/promises";
import { Decoder, Stream } from "@garmin/fitsdk";

const SUMMARY_FIELDS = [
  "sport", "subSport", "totalElapsedTime", "totalTimerTime", "totalDistance",
  "avgPower", "maxPower", "normalizedPower", "trainingStressScore", "intensityFactor", "thresholdPower",
  "avgHeartRate", "maxHeartRate", "avgCadence", "maxCadence", "avgSpeed", "maxSpeed",
  "totalWork", "totalCalories", "totalAscent",
  "totalTrainingEffect", "totalAnaerobicTrainingEffect", "trainingLoadPeak",
];

const show = (v: unknown) => (v === undefined ? "—" : v instanceof Date ? v.toISOString() : String(v));

for (const path of process.argv.slice(2)) {
  const bytes = await readFile(path);
  const d = new Decoder(Stream.fromByteArray(Array.from(bytes)));
  if (!d.isFIT()) {
    console.log(`${path}: not a FIT file\n`);
    continue;
  }
  const crcOk = d.checkIntegrity(); // must run before read()
  const { messages: m, errors } = d.read({ expandSubFields: true }) as any;

  console.log(`\n=== ${path} (${bytes.length} bytes${crcOk ? ", CRC ok" : ", CRC BAD"}) ===`);
  if (errors.length) console.log(`errors: ${errors.join("; ")}`);

  const f = m.fileIdMesgs?.[0] ?? {};
  console.log(`file_id:  ${show(f.manufacturer)} / ${show(f.garminProduct ?? f.product)} (product ${show(f.product)}), serial ${show(f.serialNumber)}, type ${show(f.type)}`);
  for (const di of m.deviceInfoMesgs ?? []) {
    console.log(`device:   [${show(di.deviceIndex)}] ${show(di.manufacturer)} / ${show(di.garminProduct ?? di.product)}, serial ${show(di.serialNumber)}`);
  }
  const up = m.userProfileMesgs?.[0];
  if (up) console.log(`profile:  weight ${show(up.weight)} kg, FTP/zones present: ${Boolean(m.zonesTargetMesgs?.length)}`);

  for (const [i, s] of (m.sessionMesgs ?? []).entries()) {
    console.log(`\nsession ${i}:`);
    for (const k of SUMMARY_FIELDS) console.log(`  ${k.padEnd(30)} ${show(s[k])}`);
  }
  console.log(`\nlaps: ${m.lapMesgs?.length ?? 0}` + (m.lapMesgs?.length ? ` (first lap avgPower ${show(m.lapMesgs[0].avgPower)}, maxPower ${show(m.lapMesgs[0].maxPower)})` : ""));

  const recs = m.recordMesgs ?? [];
  const fields = new Set<string>();
  for (const r of recs) for (const k of Object.keys(r)) fields.add(k);
  console.log(`records: ${recs.length}, fields: ${[...fields].sort().join(", ")}`);
  const others = Object.entries(m)
    .filter(([k, v]) => !["fileIdMesgs", "deviceInfoMesgs", "sessionMesgs", "lapMesgs", "recordMesgs"].includes(k) && Array.isArray(v))
    .map(([k, v]) => `${k.replace(/Mesgs$/, "")}(${(v as unknown[]).length})`);
  console.log(`other messages: ${others.join(", ") || "none"}`);
}
