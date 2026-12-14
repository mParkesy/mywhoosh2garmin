import { test } from "node:test";
import assert from "node:assert/strict";
import { Decoder, Encoder, Profile, Stream } from "@garmin/fitsdk";
import { fixFitFile, summarise } from "../src/fitfix.ts";

const N = Profile.MesgNum;
const DEVICE = { product: 4536, serialNumber: 3509955063 };

// Builds a file shaped like a MyWhoosh export: non-Garmin device,
// temperature on every record, summary values missing or zero.
export function makeMyWhooshLikeFit(opts: { sessionExtras?: Record<string, unknown> } = {}): Uint8Array {
  const start = new Date("2026-11-28T08:00:00Z");
  const at = (s: number) => new Date(start.getTime() + s * 1000);
  const enc: any = new Encoder();
  enc.onMesg(N.FILE_ID, { type: "activity", manufacturer: "development", product: 0, serialNumber: 1, timeCreated: start });
  enc.onMesg(N.DEVICE_INFO, { timestamp: start, deviceIndex: "creator", manufacturer: "development", product: 0, serialNumber: 1 });
  enc.onMesg(N.EVENT, { timestamp: start, event: "timer", eventType: "start" });
  const powers = [200, 210, 220, 230];
  const hrs = [140, 142, 150, 151];
  const cads = [85, 90, 91, 92];
  for (let i = 0; i < 4; i++) {
    enc.onMesg(N.RECORD, { timestamp: at(i), power: powers[i], heartRate: hrs[i], cadence: cads[i], temperature: 25, distance: i * 10 });
  }
  enc.onMesg(N.EVENT, { timestamp: at(3), event: "timer", eventType: "stopAll" });
  // Two laps: records 0-1 and 2-3
  enc.onMesg(N.LAP, { timestamp: at(1), startTime: at(0), totalElapsedTime: 2, totalTimerTime: 2 });
  enc.onMesg(N.LAP, { timestamp: at(3), startTime: at(2), totalElapsedTime: 2, totalTimerTime: 2 });
  enc.onMesg(N.SESSION, {
    timestamp: at(3), startTime: start, totalElapsedTime: 4, totalTimerTime: 4,
    sport: "cycling", subSport: "virtualActivity", avgPower: 0, numLaps: 2, ...opts.sessionExtras,
  });
  enc.onMesg(N.ACTIVITY, { timestamp: at(3), numSessions: 1, type: "manual" });
  return enc.close();
}

function decode(bytes: Uint8Array) {
  const d = new Decoder(Stream.fromByteArray(Array.from(bytes)));
  assert.ok(d.checkIntegrity(), "output CRC valid");
  const { messages, errors } = d.read();
  assert.equal(errors.length, 0);
  return messages as Record<string, any[]>;
}

test("fills session summary, strips temperature, sets device", () => {
  const out = decode(fixFitFile(makeMyWhooshLikeFit(), DEVICE));

  const s = out.sessionMesgs[0];
  assert.equal(s.avgPower, 215); // floor(860/4)
  assert.equal(s.maxPower, 230);
  assert.equal(s.avgHeartRate, 145); // floor(583/4)
  assert.equal(s.maxHeartRate, 151);
  assert.equal(s.avgCadence, 89); // floor(358/4)
  assert.equal(s.maxCadence, 92);
  assert.equal(s.totalWork, 860); // 1 s per sample
  assert.equal(s.totalCalories, 1); // round(0.86 kJ)
  assert.equal(s.sport, "cycling");

  for (const r of out.recordMesgs) assert.equal(r.temperature, undefined);
  assert.equal(out.recordMesgs[2].power, 220);

  for (const m of [out.fileIdMesgs[0], ...out.deviceInfoMesgs]) {
    assert.equal(m.manufacturer, "garmin");
    assert.equal(m.product, 4536);
    assert.equal(m.serialNumber, 3509955063);
  }
  assert.equal(out.fileIdMesgs[0].garminProduct, "fenix8");
});

test("fills each lap from its own records", () => {
  const out = decode(fixFitFile(makeMyWhooshLikeFit(), DEVICE));
  const [l1, l2] = out.lapMesgs;
  assert.equal(l1.avgPower, 205);
  assert.equal(l1.maxPower, 210);
  assert.equal(l2.avgPower, 225);
  assert.equal(l2.maxHeartRate, 151);
});

test("never overwrites values MyWhoosh already set", () => {
  const out = decode(
    fixFitFile(makeMyWhooshLikeFit({ sessionExtras: { avgPower: 300, maxPower: 999, totalCalories: 50 } }), DEVICE),
  );
  const s = out.sessionMesgs[0];
  assert.equal(s.avgPower, 300);
  assert.equal(s.maxPower, 999);
  assert.equal(s.totalCalories, 50);
  assert.equal(s.avgHeartRate, 145); // still filled, it was missing
});

test("work caps long gaps (pauses) at 5 s", () => {
  const t = (s: number) => new Date(1_700_000_000_000 + s * 1000);
  const s = summarise([
    { timestamp: t(0), power: 100 },
    { timestamp: t(600), power: 100 }, // 10-minute gap
  ]);
  assert.equal(s.totalWork, 100 * 5 + 100 * 1);
});

test("rejects non-activity files", () => {
  const enc: any = new Encoder();
  enc.onMesg(N.FILE_ID, { type: "course", manufacturer: "development", product: 0 });
  assert.throws(() => fixFitFile(enc.close(), DEVICE), /not an activity file/);
});
