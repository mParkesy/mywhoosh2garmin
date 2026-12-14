import { test } from "node:test";
import assert from "node:assert/strict";
import { expiresSoon, login, refreshToken, uploadFIT } from "../src/garmin.ts";

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
export const fakeJwt = (claims: object) => `${b64url({ alg: "none" })}.${b64url(claims)}.sig`;

// Fake Garmin: SSO widget (optionally with MFA) → DI token exchange at diauth.
function mockGarmin(opts: { mfa: boolean; expectedCode?: string; acceptedClientId?: string }) {
  const calls: { method: string; url: URL; body?: string; headers: Record<string, string> }[] = [];
  const html = (title: string, extra = "") =>
    new Response(`<html><head><title>${title}</title></head><body>${extra}</body></html>`, { status: 200 });
  const success = 'href="https://sso.garmin.com/sso/embed?ticket=ST-123-abc"';

  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method, url, body: init.body as string | undefined, headers });

    if (url.pathname === "/sso/embed") return new Response("ok", { headers: { "Set-Cookie": "GARMIN-SSO=1; Path=/" } });
    if (url.pathname === "/sso/signin" && method === "GET") return html("Sign In", '<input name="_csrf" value="csrf1"/>');
    if (url.pathname === "/sso/signin" && method === "POST") {
      if (!opts.mfa) return html("Success", success);
      return new Response(null, {
        status: 302,
        headers: { Location: "/sso/verifyMFA/loginEnterMfaCode?x=1", "Set-Cookie": "MFA-SESSION=abc; Path=/" },
      });
    }
    if (url.pathname === "/sso/verifyMFA/loginEnterMfaCode" && method === "GET") {
      return html("Enter MFA code for login", '<input name="_csrf" value="csrf2"/>');
    }
    if (url.pathname === "/sso/verifyMFA/loginEnterMfaCode" && method === "POST") {
      const form = new URLSearchParams(init.body as string);
      if (form.get("mfa-code") !== opts.expectedCode || form.get("_csrf") !== "csrf2") return html("Enter MFA code for login");
      return html("Success", success);
    }
    if (url.hostname === "diauth.garmin.com") {
      const form = new URLSearchParams(init.body as string);
      const clientId = form.get("client_id")!;
      assert.equal(headers.Authorization, "Basic " + btoa(`${clientId}:`));
      if (clientId !== (opts.acceptedClientId ?? "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2")) return new Response("{}", { status: 400 });
      return Response.json({
        access_token: fakeJwt({ client_id: clientId, exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: `rt-${calls.length}`,
      });
    }
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;
  return calls;
}

test("login with MFA prompts for the code and gets DI tokens", async () => {
  const calls = mockGarmin({ mfa: true, expectedCode: "123456" });
  let prompted = 0;
  const token = await login("me@example.com", "pw", async () => {
    prompted++;
    return " 123 456 ";
  });
  assert.equal(prompted, 1);
  assert.equal(token.client_id, "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2");
  assert.equal(token.domain, "garmin.com");
  assert.match(token.refresh_token, /^rt-/);

  const verify = calls.find((c) => c.method === "POST" && c.url.pathname === "/sso/verifyMFA/loginEnterMfaCode")!;
  assert.ok(verify.headers.Cookie?.includes("MFA-SESSION=abc"), "session cookie carried to MFA step");

  const exchange = new URLSearchParams(calls.find((c) => c.url.hostname === "diauth.garmin.com")!.body);
  assert.equal(exchange.get("service_ticket"), "ST-123-abc");
  assert.equal(exchange.get("service_url"), "https://sso.garmin.com/sso/embed");
  assert.equal(exchange.get("grant_type"), "https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket");
  // Never touches the rate-limited OAuth1 exchange
  assert.ok(!calls.some((c) => c.url.pathname.includes("/oauth-service/")));
});

test("falls back through DI client IDs", async () => {
  const calls = mockGarmin({ mfa: false, acceptedClientId: "GARMIN_CONNECT_MOBILE_ANDROID_DI" });
  const token = await login("me@example.com", "pw");
  assert.equal(token.client_id, "GARMIN_CONNECT_MOBILE_ANDROID_DI");
  assert.equal(calls.filter((c) => c.url.hostname === "diauth.garmin.com").length, 3);
});

test("wrong MFA code fails clearly", async () => {
  mockGarmin({ mfa: true, expectedCode: "123456" });
  await assert.rejects(login("me@example.com", "pw", async () => "000000"), /check credentials or MFA code/);
});

test("MFA without a prompt explains what to do", async () => {
  mockGarmin({ mfa: true });
  await assert.rejects(login("me@example.com", "pw"), /npm run garmin-login/);
});

test("refresh uses diauth and keeps the rotated refresh token", async () => {
  const calls = mockGarmin({ mfa: false });
  const old = { access_token: fakeJwt({ exp: 0 }), refresh_token: "rt-old", client_id: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2", domain: "garmin.com" };
  assert.ok(expiresSoon(old));
  const fresh = await refreshToken(old);
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), "rt-old");
  assert.notEqual(fresh.refresh_token, "rt-old");
  assert.ok(!expiresSoon(fresh));
});

test("upload sends the DI bearer token to connectapi", async () => {
  let seen: { url: string; headers: Record<string, string> } | undefined;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    seen = { url: String(input), headers: init.headers as Record<string, string> };
    return Response.json({ detailedImportResult: { failures: [] } }, { status: 201 });
  }) as typeof fetch;
  const res = await uploadFIT({ access_token: "AT", refresh_token: "RT", client_id: "c", domain: "garmin.com" }, new Uint8Array([1]), "x.fit");
  assert.equal(res.status, 201);
  assert.equal(seen!.url, "https://connectapi.garmin.com/upload-service/upload/.fit");
  assert.equal(seen!.headers.Authorization, "Bearer AT");
  assert.equal(seen!.headers.NK, "NT");
});
