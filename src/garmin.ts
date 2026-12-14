// Port of garmin/sso.go, garmin/client.go and garmin/tokens.go

import { oauth1Header } from "./oauth1.ts";

const OAUTH_CONSUMER_URL = "https://thegarth.s3.amazonaws.com/oauth_consumer.json";
const SSO_USER_AGENT = "com.garmin.android.apps.connectmobile";
const API_USER_AGENT = "GCM-iOS-5.19.1.2";

export interface OAuth1Token {
  oauth_token: string;
  oauth_token_secret: string;
  mfa_token?: string;
  mfa_expiration_timestamp?: string;
  domain?: string;
}

export interface OAuth2Token {
  scope: string;
  jti: string;
  token_type: string;
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at: number;
  refresh_token_expires_in: number;
  refresh_token_expires_at: number;
}

interface Consumer {
  consumer_key: string;
  consumer_secret: string;
}

export class DuplicateActivityError extends Error {}

const nowSecs = () => Math.floor(Date.now() / 1000);
export const isExpired = (t: OAuth2Token) => t.expires_at < nowSecs();

async function fetchConsumer(): Promise<Consumer> {
  const resp = await fetch(OAUTH_CONSUMER_URL);
  if (resp.status !== 200) throw new Error(`consumer fetch HTTP ${resp.status}`);
  return (await resp.json()) as Consumer;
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
        body = undefined; // redirects after POST become GET, as Go's http client does
        continue;
      }

      this.lastURL = current;
      const text = await resp.text();
      if (resp.status >= 400) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
      return text;
    }
    throw new Error("too many redirects");
  }
}

// ---------------------------------------------------------------------------
// Login (full SSO flow, with optional MFA) — only needed once; the OAuth1 token lasts ~1 year
// ---------------------------------------------------------------------------

export async function login(
  email: string,
  password: string,
  promptMfa?: () => Promise<string>,
  domain = "garmin.com",
): Promise<{ oauth1: OAuth1Token; oauth2: OAuth2Token }> {
  const consumer = await fetchConsumer();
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

  // Two-factor sign-in: Garmin shows an "Enter MFA code" page (same flow as garth)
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

  const ticket = body.match(/embed\?ticket=([^"]+)"/)?.[1];
  if (!ticket) throw new Error("ticket not found in response");

  const oauth1 = await getOAuth1Token(consumer, ticket, domain);
  const oauth2 = await exchangeOAuth2(consumer, oauth1, domain);
  return { oauth1, oauth2 };
}

async function getOAuth1Token(consumer: Consumer, ticket: string, domain: string): Promise<OAuth1Token> {
  const url =
    `https://connectapi.${domain}/oauth-service/oauth/preauthorized?` +
    new URLSearchParams({ ticket, "login-url": `https://sso.${domain}/sso/embed`, "accepts-mfa-tokens": "true" });

  const auth = await oauth1Header({ method: "GET", url, consumerKey: consumer.consumer_key, consumerSecret: consumer.consumer_secret });
  const resp = await fetch(url, { headers: { Authorization: auth, "User-Agent": SSO_USER_AGENT } });
  const text = await resp.text();
  if (resp.status !== 200) throw new Error(`preauthorized HTTP ${resp.status}: ${text.slice(0, 300)}`);

  const v = new URLSearchParams(text);
  return {
    oauth_token: v.get("oauth_token") ?? "",
    oauth_token_secret: v.get("oauth_token_secret") ?? "",
    mfa_token: v.get("mfa_token") || undefined,
    mfa_expiration_timestamp: v.get("mfa_expiration_timestamp") || undefined,
    domain,
  };
}

async function exchangeOAuth2(consumer: Consumer, oauth1: OAuth1Token, domain: string): Promise<OAuth2Token> {
  const url = `https://connectapi.${domain}/oauth-service/oauth/exchange/user/2.0`;
  const form = new URLSearchParams();
  if (oauth1.mfa_token) form.set("mfa_token", oauth1.mfa_token);

  const auth = await oauth1Header({
    method: "POST",
    url,
    consumerKey: consumer.consumer_key,
    consumerSecret: consumer.consumer_secret,
    token: oauth1.oauth_token,
    tokenSecret: oauth1.oauth_token_secret,
    formBody: form,
  });
  const resp = await fetch(url, {
    method: "POST",
    headers: { Authorization: auth, "User-Agent": SSO_USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const text = await resp.text();
  if (resp.status !== 200) throw new Error(`exchange HTTP ${resp.status}: ${text.slice(0, 300)}`);

  const raw = JSON.parse(text);
  const now = nowSecs();
  return {
    ...raw,
    expires_at: now + raw.expires_in,
    refresh_token_expires_at: now + raw.refresh_token_expires_in,
  };
}

/** OAuth1 → fresh OAuth2 (what the Go app does when its cached OAuth2 has expired). */
export async function refreshOAuth2(oauth1: OAuth1Token): Promise<OAuth2Token> {
  return exchangeOAuth2(await fetchConsumer(), oauth1, oauth1.domain || "garmin.com");
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/** Returns the HTTP status and body; caller handles 401 refresh-and-retry. */
export async function uploadFIT(oauth2: OAuth2Token, fit: Uint8Array, filename: string, domain = "garmin.com") {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(fit)], { type: "application/octet-stream" }), filename);

  const resp = await fetch(`https://connectapi.${domain}/upload-service/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${oauth2.access_token}`,
      "User-Agent": API_USER_AGENT,
      "DI-Backend": `connectapi.${domain}`,
      NK: "NT",
    },
    body: form,
  });
  return { status: resp.status, body: await resp.text() };
}

export function checkUploadResult(status: number, body: string): void {
  if (status === 409) throw new DuplicateActivityError("duplicate activity (already on Garmin)");
  if (status >= 400) throw new Error(`upload failed (HTTP ${status}): ${body.slice(0, 300)}`);
  try {
    const failures = JSON.parse(body)?.detailedImportResult?.failures;
    if (Array.isArray(failures) && failures.length) {
      const text = JSON.stringify(failures);
      if (/duplicate/i.test(text)) throw new DuplicateActivityError("duplicate activity (already on Garmin)");
      throw new Error(`upload reported failures: ${JSON.stringify(failures).slice(0, 300)}`);
    }
  } catch (e) {
    if (e instanceof DuplicateActivityError || (e instanceof Error && e.message.startsWith("upload reported"))) throw e;
  }
}
