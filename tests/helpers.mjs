// Shared by the test files: D1 on top of node:sqlite, a cookie-keeping browser, fake logins.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";

export const ORIGIN = "https://staging.mybaseballgame.com";
export const schema = ["0004_members", "0005_logs_assistants"].map((f) => readFileSync(new URL(`../migrations/${f}.sql`, import.meta.url), "utf8")).join("\n");

// Just enough of D1 on top of node:sqlite: prepare/bind/first/all/run + atomic batch.
export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(schema);
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    exec: () => db.prepare(sql).run(...args),
  });
  return {
    raw: db, prepare: (sql) => statement(sql),
    async batch(list) {
      db.exec("BEGIN");
      try { const done = list.map((s) => ({ meta: { changes: Number(s.exec().changes) } })); db.exec("COMMIT"); return done; } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
}
export const makeEnv = (extra = {}) => ({
  ENVIRONMENT: "development", TURNSTILE_TEST_MODE: "true", TURNSTILE_SITE_KEY: "k", TURNSTILE_SECRET_KEY: "s",
  MEMBERS_ENABLED: "true", MEMBER_SECRET: "x".repeat(40), EMAIL_TEST_MODE: "true",
  GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gs", LINE_CHANNEL_ID: "lid", LINE_CHANNEL_SECRET: "ls",
  DB: fakeD1(), ...extra,
});
// A browser: keeps cookies, sends Origin on writes.
export function browser(env, ip = "1.1.1.1") {
  const jar = new Map();
  const call = async (method, path, body, headers = {}) => {
    const response = await worker.fetch(new Request(ORIGIN + path, {
      method, redirect: "manual",
      headers: { "cf-connecting-ip": ip, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(method === "GET" ? {} : { origin: ORIGIN, "content-type": "application/json" }), ...headers },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    }), env);
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split("; "), i = pair.indexOf("=");
      if (attrs.includes("Max-Age=0")) jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await response.text();
    return { status: response.status, location: response.headers.get("location"), headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  return { jar, call };
}
export async function emailLogin(b, email, link) {
  const start = await b.call("POST", "/api/auth/email/start", { email, turnstileToken: "test-token" });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  return b.call("POST", "/api/auth/email/verify", { email, code: start.body.devCode, link });
}
export const jwt = (claims) => ["{}", JSON.stringify(claims), "x"].map((s) => Buffer.from(s).toString("base64url")).join(".");
// Fake Google/LINE: hands back a token for `user`, checking what the Worker sent.
export async function oauthLogin(b, provider, user, { link = false, tamper = {} } = {}) {
  const start = await b.call("GET", `/api/auth/${provider}/start${link ? "?link=1" : ""}`);
  if (!start.location.startsWith("https://acc")) return start;
  const auth = new URL(start.location).searchParams;
  assert.equal(auth.get("redirect_uri"), `${ORIGIN}/api/auth/${provider}/callback`);
  assert.match(auth.get("state"), /^[0-9a-f]{32}$/);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const sent = new URLSearchParams(init.body);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sent.get("code_verifier")));
    assert.equal(Buffer.from(digest).toString("base64url"), auth.get("code_challenge"), "PKCE verifier matches");
    assert.equal(new URL(url).hostname, provider === "google" ? "oauth2.googleapis.com" : "api.line.me");
    return Response.json({ id_token: jwt({
      iss: provider === "google" ? "https://accounts.google.com" : "https://access.line.me", aud: auth.get("client_id"),
      exp: Date.now() / 1000 + 600, nonce: auth.get("nonce"), ...user, ...tamper.claims }) });
  };
  try { return await b.call("GET", `/api/auth/${provider}/callback?code=c&state=${tamper.state || auth.get("state")}`); } finally { globalThis.fetch = realFetch; }
}
export const result = (r) => new URL(r.location).searchParams.get("member");
export const count = (env, table) => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

