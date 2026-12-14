// Port of mywhoosh/client.go

const LOGIN_URL = "https://services.mywhoosh.com/http-service/api/login";
const ACTIVITIES_BASE = "https://service14.mywhoosh.com/v2/";

export interface Activity {
  id: string;
  title?: string;
  date: number; // unix seconds
  activityFileId?: string;
  distance?: number;
  rideDuration?: string;
  watt?: number;
  heartrate?: number;
  startDatetime?: string;
}

export interface MyWhooshSession {
  accessToken: string;
  whooshId: string;
}

async function readError(resp: Response): Promise<string> {
  const text = await resp.text();
  return `HTTP ${resp.status}: ${text.slice(0, 300)}`;
}

export async function login(email: string, password: string): Promise<MyWhooshSession> {
  const resp = await fetch(LOGIN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Username: email,
      Password: password,
      Platform: "Android",
      Action: 1001,
      CorrelationId: crypto.randomUUID(),
      DeviceId: crypto.randomUUID(),
      Authorization: "",
    }),
  });
  if (resp.status >= 400) throw new Error(`MyWhoosh login failed (${await readError(resp)})`);

  const result = (await resp.json()) as {
    Success?: boolean;
    Message?: string;
    AccessToken?: string;
    WhooshId?: string;
  };
  if (!result.Success) throw new Error(`MyWhoosh login failed: ${result.Message || "unknown error"}`);
  if (!result.AccessToken) throw new Error("MyWhoosh login failed: no access token in response");

  return { accessToken: result.AccessToken, whooshId: result.WhooshId ?? "" };
}

/**
 * Activities from the last `days` days, newest first.
 * The Go version pages through every activity then filters; this stops paging
 * once it passes the cutoff (same result, fewer requests).
 */
export async function getRecentActivities(token: string, days: number): Promise<Activity[]> {
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const recent: Activity[] = [];

  for (let page = 1; ; page++) {
    const resp = await fetch(ACTIVITIES_BASE + "rider/profile/activities", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sortDate: "DESC", page }),
    });
    if (resp.status >= 400) throw new Error(`fetch activities failed (${await readError(resp)})`);

    const body = (await resp.json()) as { data?: { results?: Activity[]; totalPages?: number } };
    const results = body.data?.results ?? [];
    const totalPages = body.data?.totalPages ?? 0;

    for (const a of results) {
      if (!a || a.id === undefined) continue;
      if (a.date >= cutoff) {
        recent.push({ ...a, id: String(a.id) });
      } else {
        return recent; // sorted DESC, nothing older is wanted
      }
    }
    if (page >= totalPages) return recent;
  }
}

/** Downloads the FIT file via MyWhoosh's pre-signed S3 URL. */
export async function downloadFitFile(token: string, fileId: string): Promise<Uint8Array> {
  const resp = await fetch(ACTIVITIES_BASE + "rider/profile/download-activity-file", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ fileId }),
  });
  if (resp.status >= 400) throw new Error(`download failed (${await readError(resp)})`);

  const { data } = (await resp.json()) as { data?: string };
  if (!data) throw new Error("no download URL in response");

  const fitResp = await fetch(data);
  if (fitResp.status >= 400) throw new Error(`FIT download failed (HTTP ${fitResp.status})`);
  return new Uint8Array(await fitResp.arrayBuffer());
}

export function describe(a: Activity): string {
  const when = a.startDatetime || new Date(a.date * 1000).toISOString();
  return `${a.title || "Activity"} (${when})`;
}
