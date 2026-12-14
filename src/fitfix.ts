// Port of fitfix.go, extended. For each MyWhoosh FIT file it:
//  - fills in missing session/lap summary values from the per-second records
//    (avg + max power, HR and cadence, total work, calories)
//  - strips the fake temperature from records
//  - sets the device to your own Garmin so Connect treats it as a native ride
// Values MyWhoosh already set are never overwritten.

import { Decoder, Encoder, Profile, Stream } from "@garmin/fitsdk";

export interface Device {
  product: number; // Garmin product ID, e.g. 4536 = fenix 8
  serialNumber: number; // your watch's serial number
}

type Mesg = Record<string, unknown>;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const needsFix = (v: unknown) => !isNum(v) || v === 0;
const floorAvg = (vals: number[]) => Math.floor(vals.reduce((s, v) => s + v, 0) / vals.length);
const ms = (v: unknown) => (v instanceof Date ? v.getTime() : NaN);

// Gaps longer than this (pauses, dropouts) only count this long towards work
const MAX_SAMPLE_GAP_S = 5;

interface Summary {
  avgPower?: number;
  maxPower?: number;
  avgHeartRate?: number;
  maxHeartRate?: number;
  avgCadence?: number;
  maxCadence?: number;
  totalWork?: number; // joules
  totalCalories?: number; // kcal
}

/** Works out summary values from a run of records. */
export function summarise(records: Mesg[]): Summary {
  const powers: number[] = [];
  const hrs: number[] = [];
  const cads: number[] = [];
  let work = 0;

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (isNum(r.power)) {
      powers.push(r.power);
      const next = records[i + 1];
      const dt = next ? (ms(next.timestamp) - ms(r.timestamp)) / 1000 : 1;
      if (Number.isFinite(dt) && dt > 0) work += r.power * Math.min(dt, MAX_SAMPLE_GAP_S);
    }
    if (isNum(r.heartRate)) hrs.push(r.heartRate);
    if (isNum(r.cadence)) cads.push(r.cadence);
  }

  const s: Summary = {};
  if (powers.length) {
    s.avgPower = floorAvg(powers);
    s.maxPower = Math.max(...powers);
    s.totalWork = Math.round(work);
    // Rule of thumb used by cycling apps: 1 kJ of work ≈ 1 kcal burned
    // (assumes ~24% gross efficiency, which cancels out the kJ→kcal factor)
    s.totalCalories = Math.round(work / 1000);
  }
  if (hrs.length) {
    s.avgHeartRate = floorAvg(hrs);
    s.maxHeartRate = Math.max(...hrs);
  }
  if (cads.length) {
    s.avgCadence = floorAvg(cads);
    s.maxCadence = Math.max(...cads);
  }
  return s;
}

/** Copies summary values into a session/lap only where the file left them blank or zero. */
function fillMissing(mesg: Mesg, s: Summary, label: string, log: (m: string) => void) {
  const filled: string[] = [];
  for (const [k, v] of Object.entries(s)) {
    if (v !== undefined && needsFix(mesg[k])) {
      mesg[k] = v;
      filled.push(`${k}=${v}`);
    }
  }
  if (filled.length) log(`  → ${label}: ${filled.join(", ")}`);
}

export function fixFitFile(input: Uint8Array, device: Device, log: (msg: string) => void = () => {}): Uint8Array {
  const stream = Stream.fromByteArray(Array.from(input));
  const decoder = new Decoder(stream);
  if (!decoder.isFIT()) throw new Error("not a FIT file");
  if (!decoder.checkIntegrity()) throw new Error("FIT file failed integrity check");

  // Keep every message in file order. Expansion options are off so the
  // decoded values map straight back onto the original fields when re-encoded.
  const mesgs: { mesgNum: number; mesg: Mesg }[] = [];
  const { errors } = decoder.read({
    mesgListener: (mesgNum: number, mesg: any) => {
      mesgs.push({ mesgNum, mesg: mesg as Mesg });
    },
    expandSubFields: false,
    expandComponents: false,
    mergeHeartRates: false,
    applyScaleAndOffset: true,
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
  });
  if (errors.length) throw new Error(`decode: ${errors[0]}`);

  const N = Profile.MesgNum;
  const fileId = mesgs.find((m) => m.mesgNum === N.FILE_ID);
  if (!fileId || fileId.mesg.type !== "activity") {
    throw new Error(`not an activity file (got ${fileId?.mesg.type ?? "no file_id"})`);
  }

  const records = mesgs.filter((m) => m.mesgNum === N.RECORD).map((m) => m.mesg);
  for (const r of records) delete r.temperature;
  log(`Records: ${records.length} (temperature stripped)`);

  // Sessions use every record; laps use the records inside their own time window
  for (const { mesgNum, mesg } of mesgs) {
    if (mesgNum === N.SESSION) {
      fillMissing(mesg, summarise(records), "session", log);
    } else if (mesgNum === N.LAP) {
      const start = ms(mesg.startTime);
      const end = ms(mesg.timestamp);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const inLap = records.filter((r) => ms(r.timestamp) >= start && ms(r.timestamp) <= end);
      if (inLap.length) fillMissing(mesg, summarise(inLap), "lap", log);
    }
  }

  // Set the device on file_id and every device_info
  for (const { mesgNum, mesg } of mesgs) {
    if (mesgNum !== N.FILE_ID && mesgNum !== N.DEVICE_INFO) continue;
    mesg.manufacturer = "garmin";
    mesg.product = device.product;
    mesg.serialNumber = device.serialNumber;
    delete mesg.garminProduct; // subfield, ignored by the encoder anyway
  }
  log(`  → device: Garmin product ${device.product}, serial ${device.serialNumber}`);

  const encoder = new Encoder();
  for (const { mesgNum, mesg } of mesgs) encoder.onMesg(mesgNum, mesg as any);
  return encoder.close();
}
