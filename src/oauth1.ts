// Minimal OAuth 1.0a HMAC-SHA1 signer using Web Crypto (works in Workers and Node).
// Replaces github.com/dghubble/oauth1 from the Go version.

export const pct = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

export interface OAuth1Params {
  method: string;
  url: string; // may include a query string
  consumerKey: string;
  consumerSecret: string;
  token?: string;
  tokenSecret?: string;
  formBody?: URLSearchParams; // x-www-form-urlencoded body params are signed too
  nonce?: string; // for tests
  timestamp?: string; // for tests
}

export async function oauth1Header(p: OAuth1Params): Promise<string> {
  const oauth: Record<string, string> = {
    oauth_consumer_key: p.consumerKey,
    oauth_nonce: p.nonce ?? crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: p.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_version: "1.0",
  };
  if (p.token) oauth.oauth_token = p.token;

  const u = new URL(p.url);
  const pairs: [string, string][] = [];
  u.searchParams.forEach((v, k) => pairs.push([k, v]));
  p.formBody?.forEach((v, k) => pairs.push([k, v]));
  for (const [k, v] of Object.entries(oauth)) pairs.push([k, v]);

  const paramString = pairs
    .map(([k, v]) => [pct(k), pct(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const base = [p.method.toUpperCase(), pct(baseUrl), pct(paramString)].join("&");
  const key = `${pct(p.consumerSecret)}&${pct(p.tokenSecret ?? "")}`;

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(base));
  oauth.oauth_signature = btoa(String.fromCharCode(...new Uint8Array(sig)));

  return (
    "OAuth " +
    Object.entries(oauth)
      .map(([k, v]) => `${pct(k)}="${pct(v)}"`)
      .join(", ")
  );
}
