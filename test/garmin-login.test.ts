import { test } from "node:test";
import assert from "node:assert/strict";
import { login } from "../src/garmin.ts";

// Fake Garmin SSO: signin page → "Enter MFA code" page → verify → Success with ticket.
function mockGarmin(opts: { mfa: boolean; expectedCode?: string }) {
  const calls: { method: string; path: string; body?: string; cookie?: string }[] = [];
  const html = (title: string, extra = "") =>
    new Response(`<html><head><title>${title}</title></head><body>${extra}</body></html>`, { status: 200 });

  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method, path: url.pathname, body: init.body as string | undefined, cookie: headers.Cookie });

    if (url.hostname === "thegarth.s3.amazonaws.com") return Response.json({ consumer_key: "ck", consumer_secret: "cs" });
    if (url.pathname === "/sso/embed") return new Response("ok", { headers: { "Set-Cookie": "GARMIN-SSO=1; Path=/" } });
    if (url.pathname === "/sso/signin" && method === "GET") return html("Sign In", '<input name="_csrf" value="csrf1"/>');
    if (url.pathname === "/sso/signin" && method === "POST") {
      if (!opts.mfa) return html("Success", 'href="https://sso.garmin.com/sso/embed?ticket=ST-123"');
      // Garmin redirects to the MFA page after a correct password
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
      return html("Success", 'href="https://sso.garmin.com/sso/embed?ticket=ST-MFA"');
    }
    if (url.pathname === "/oauth-service/oauth/preauthorized") {
      assert.ok(url.searchParams.get("ticket")?.startsWith("ST-"));
      return new Response("oauth_token=ot&oauth_token_secret=os&mfa_token=mt");
    }
    if (url.pathname.endsWith("/exchange/user/2.0")) {
      return Response.json({ access_token: "at", expires_in: 3600, refresh_token_expires_in: 7200 });
    }
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;
  return calls;
}

test("login with MFA prompts for the code and completes", async () => {
  const calls = mockGarmin({ mfa: true, expectedCode: "123456" });
  let prompted = 0;
  const { oauth1, oauth2 } = await login("me@example.com", "pw", async () => {
    prompted++;
    return " 123 456 ";
  });
  assert.equal(prompted, 1);
  assert.equal(oauth1.oauth_token, "ot");
  assert.equal(oauth1.mfa_token, "mt");
  assert.equal(oauth2.access_token, "at");

  const verify = calls.find((c) => c.method === "POST" && c.path === "/sso/verifyMFA/loginEnterMfaCode")!;
  assert.ok(verify.cookie?.includes("MFA-SESSION=abc"), "session cookie carried to MFA step");
  // mfa_token is signed into the OAuth2 exchange
  const exchange = calls.find((c) => c.path.endsWith("/exchange/user/2.0"))!;
  assert.equal(exchange.body, "mfa_token=mt");
});

test("wrong MFA code fails clearly", async () => {
  mockGarmin({ mfa: true, expectedCode: "123456" });
  await assert.rejects(login("me@example.com", "pw", async () => "000000"), /check credentials or MFA code/);
});

test("MFA without a prompt explains what to do", async () => {
  mockGarmin({ mfa: true });
  await assert.rejects(login("me@example.com", "pw"), /npm run garmin-login/);
});

test("login without MFA never prompts", async () => {
  mockGarmin({ mfa: false });
  const { oauth1 } = await login("me@example.com", "pw", async () => {
    throw new Error("should not prompt");
  });
  assert.equal(oauth1.oauth_token, "ot");
});
