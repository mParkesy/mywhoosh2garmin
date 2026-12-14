// Garmin Connect sign-in and upload.
//
// Sign-in uses Garmin's SSO widget (as garth and python-garminconnect do), then
// swaps the service ticket for Garmin's "DI" OAuth2 tokens at diauth.garmin.com,
// the way the Garmin Connect mobile app does. Daily runs refresh those tokens at
// diauth.garmin.com too. The older OAuth1 → OAuth2 exchange at
// connectapi.garmin.com/oauth-service/oauth/exchange/user/2.0 is not used: since
// Garmin's March 2026 changes it answers 429 to requests from cloud runners.

const SSO_USER_AGENT = "com.garmin.android.apps.connectmobile";

const DI_GRANT_TYPE = "https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket";
const DI_CLIENT_IDS = [
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI",
  "GARMIN_CONNECT_MOBILE_IOS_DI",
];

/** Headers the Garmin Connect Android app sends to its native API. */
function nativeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "User-Agent": "GCM-Android-5.23",
    "X-Garmin-User-Agent": "com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0",
    "X-Garmin-Paired-App-Version": "10861",
    "X-Garmin-Client-Platform": "Android",
    "X-App-Ver": "10861",
    "X-Lang": "en",
    "X-GCExperience": "GC5",
    "Accept-Language": "en-US,en;q=0.9",
    ...extra,
  };
}

export interface GarminToken {
  access_token: string;
  refresh_token: string;
  client_id: string;
  domain: string;
}

export class DuplicateActivityError extends Error {}
export class RateLimitedError extends Error {
  constructor(message: string, readonly retryAfterSecs?: number) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

function jwtPayload(token: string): Record<string, unknown> {
  try {
    const part = token.split(".")[1];
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return {};
  }
}

/** True if the access token expires within `marginSecs` (or its expiry can't be read). */
export function expiresSoon(token: GarminToken, marginSecs = 900): boolean {
  const exp = jwtPayload(token.access_token).exp;
  if (typeof exp !== "number") return true;
  return Date.now() / 1000 > exp - marginSecs;
}

function retryAfter(resp: Response): number | undefined {
  const v = Number(resp.headers.get("Retry-After"));
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

async function diTokenPost(domain: string, clientId: string, accept: string, form: Record<string, string>) {
  return fetch(`https://diauth.${domain}/di-oauth2-service/oauth/token`, {
    method: "POST",
    headers: nativeHeaders({
      Authorization: "Basic " + btoa(`${clientId}:`),
      Accept: accept,
      "Content-Type": "application/x-www-form-urlencoded",
      "Cache-Control": "no-cache",
    }),
    body: new URLSearchParams(form).toString(),
  });
}

function tokenFrom(data: any, fallbackClientId: string, domain: string, previousRefresh?: string): GarminToken {
  if (!data?.access_token) throw new Error("no access_token in Garmin's response");
  const clientId = jwtPayload(data.access_token).client_id;
  return {
    access_token: data.access_token,
    // Garmin usually rotates the refresh token; keep the old one if it doesn't
    refresh_token: data.refresh_token ?? previousRefresh ?? "",
    client_id: typeof clientId === "string" ? clientId : fallbackClientId,
    domain,
  };
}

/** Swaps a CAS service ticket for DI tokens, trying each client ID in turn. */
async function exchangeServiceTicket(ticket: string, serviceUrl: string, domain: string): Promise<GarminToken> {
  const failures: string[] = [];
  for (const clientId of DI_CLIENT_IDS) {
    const resp = await diTokenPost(domain, clientId, "application/json,text/html;q=0.9,*/*;q=0.8", {
      client_id: clientId,
      service_ticket: ticket,
      grant_type: DI_GRANT_TYPE,
      service_url: serviceUrl,
    });
    if (resp.status === 429) throw new RateLimitedError("Garmin token exchange rate limited", retryAfter(resp));
    const text = await resp.text();
    if (!resp.ok) {
      failures.push(`${clientId}: HTTP ${resp.status}`);
      continue;
    }
    try {
      return tokenFrom(JSON.parse(text), clientId, domain);
    } catch (e) {
      failures.push(`${clientId}: ${(e as Error).message}`);
    }
  }
  throw new Error(`Garmin token exchange failed for every client ID (${failures.join("; ")})`);
}

/** Gets a fresh access token (and usually a new refresh token) from the refresh token. */
export async function refreshToken(token: GarminToken): Promise<GarminToken> {
  const resp = await diTokenPost(token.domain, token.client_id, "application/json", {
    grant_type: "refresh_token",
    client_id: token.client_id,
    refresh_token: token.refresh_token,
  });
  if (resp.status === 429) throw new RateLimitedError("Garmin token refresh rate limited", retryAfter(resp));
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `Garmin token refresh failed (HTTP ${resp.status}): ${text.slice(0, 200)}` +
        (resp.status === 400 || resp.status === 401 ? " — run `npm run garmin-login` again" : ""),
    );
  }
  return tokenFrom(JSON.parse(text), token.client_id, token.domain, token.refresh_token);
}

// ---------------------------------------------------------------------------
// SSO session: cookie jar + manual redirects + Referer tracking
// ---------------------------------------------------------------------------

class SSOSession {
  private cookies = new Map<string, string>();
  private lastURL = "";

  private storeCookies(resp: Response) {
    for (const c of resp.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }

  private cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(method: "GET" | "POST", url: string, form?: URLSearchParams, useReferer = true): Promise<string> {
    let current = url;
    let body: string | undefined = form?.toString();
    for (let hop = 0; hop < 10; hop++) {
      const headers: Record<string, string> = { "User-Agent": SSO_USER_AGENT };
      if (this.cookies.size) headers.Cookie = this.cookieHeader();
      if (useReferer && this.lastURL) headers.Referer = this.lastURL;
      if (body !== undefined) headers["Content-Type"] = "application/x-www-form-urlencoded";

      const resp = await fetch(current, { method: body !== undefined ? method : "GET", headers, body, redirect: "manual" });
      this.storeCookies(resp);

      const location = resp.headers.get("Location");
      if (resp.status >= 300 && resp.status < 400 && location) {
        current = new URL(location, current).toString();
        body = undefined; // redirects after POST become GET
        continue;
      }

      this.lastURL = current;
      const text = await resp.text();
      if (resp.status === 429) throw new RateLimitedError("Garmin sign-in rate limited — wait a while and try again");
      if (resp.status >= 400) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
      return text;
    }
    throw new Error("too many redirects");
  }
}

// ---------------------------------------------------------------------------
// Login (full SSO flow, with optional MFA) — run once, from your own machine
// ---------------------------------------------------------------------------

export async function login(
  email: string,
  password: string,
  promptMfa?: () => Promise<string>,
  domain = "garmin.com",
): Promise<GarminToken> {
  const sess = new SSOSession();

  const ssoBase = `https://sso.${domain}`;
  const ssoEmbed = `${ssoBase}/sso/embed`;
  const embedParams = new URLSearchParams({ id: "gauth-widget", embedWidget: "true", gauthHost: `${ssoBase}/sso` });
  const signinParams = new URLSearchParams({
    id: "gauth-widget",
    embedWidget: "true",
    gauthHost: ssoEmbed,
    service: ssoEmbed,
    source: ssoEmbed,
    redirectAfterAccountLoginUrl: ssoEmbed,
    redirectAfterAccountCreationUrl: ssoEmbed,
  });

  await sess.request("GET", `${ssoEmbed}?${embedParams}`, undefined, false);

  const signinURL = `${ssoBase}/sso/signin?${signinParams}`;
  let body = await sess.request("GET", signinURL);
  const csrf = body.match(/name="_csrf"\s+value="(.+?)"/);
  if (!csrf) throw new Error("CSRF token not found in signin page");

  body = await sess.request(
    "POST",
    signinURL,
    new URLSearchParams({ username: email, password, embed: "true", _csrf: csrf[1] }),
  );

  let title = body.match(/<title>(.+?)<\/title>/)?.[1];
  if (!title) throw new Error("no title in response — login may have failed");

  // Two-factor sign-in: Garmin shows an "Enter MFA code" page
  if (title.includes("MFA")) {
    if (!promptMfa) throw new Error("Garmin MFA is enabled — run `npm run garmin-login` to sign in with your code");
    const mfaCsrf = body.match(/name="_csrf"\s+value="(.+?)"/);
    if (!mfaCsrf) throw new Error("CSRF token not found on the MFA page");
    const code = (await promptMfa()).replace(/\s+/g, "");
    body = await sess.request(
      "POST",
      `${ssoBase}/sso/verifyMFA/loginEnterMfaCode?${signinParams}`,
      new URLSearchParams({ "mfa-code": code, embed: "true", _csrf: mfaCsrf[1], fromPage: "setupEnterMfaCode" }),
    );
    title = body.match(/<title>(.+?)<\/title>/)?.[1];
    if (!title) throw new Error("no title in MFA response — the code may have been rejected");
  }

  if (title !== "Success") throw new Error(`Garmin login failed: "${title}" (check credentials or MFA code)`);

  const ticket = body.match(/\?ticket=(ST-[^"&\s]+)/)?.[1];
  if (!ticket) throw new Error("ticket not found in response");

  // The service URL must match the one the ticket was issued for
  return exchangeServiceTicket(ticket, ssoEmbed, domain);
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/** Returns the HTTP status and body; caller handles 401 refresh-and-retry. */
export async function uploadFIT(token: GarminToken, fit: Uint8Array, filename: string) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(fit)], { type: "application/octet-stream" }), filename);

  const resp = await fetch(`https://connectapi.${token.domain}/upload-service/upload/.fit`, {
    method: "POST",
    headers: nativeHeaders({
      Authorization: `Bearer ${token.access_token}`,
      Accept: "application/json",
      NK: "NT",
      origin: `https://sso.${token.domain}`,
      "User-Agent": "GCM-iOS-5.7.2.1",
    }),
    body: form,
  });
  return { status: resp.status, body: await resp.text(), retryAfterSecs: retryAfter(resp) };
}

export function checkUploadResult(status: number, body: string): void {
  if (status === 409) throw new DuplicateActivityError("duplicate activity (already on Garmin)");
  if (status === 429) throw new RateLimitedError("upload rate limited");
  if (status >= 400) throw new Error(`upload failed (HTTP ${status}): ${body.slice(0, 300)}`);
  try {
    const failures = JSON.parse(body)?.detailedImportResult?.failures;
    if (Array.isArray(failures) && failures.length) {
      const text = JSON.stringify(failures);
      if (/duplicate/i.test(text)) throw new DuplicateActivityError("duplicate activity (already on Garmin)");
      throw new Error(`upload reported failures: ${text.slice(0, 300)}`);
    }
  } catch (e) {
    if (e instanceof DuplicateActivityError || (e instanceof Error && e.message.startsWith("upload reported"))) throw e;
  }
}
