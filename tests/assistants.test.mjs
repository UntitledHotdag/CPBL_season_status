import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import worker from "../worker/index.js";
import { browser, count, makeEnv, oauthLogin, ORIGIN } from "./helpers.mjs";

const CLAUDE = "https://claude.ai/api/mcp/auth_callback", on = (extra) => makeEnv({ ASSISTANTS_ENABLED: "true", ...extra });
const send = (env, path, init = {}) => worker.fetch(new Request(ORIGIN + path, { redirect: "manual", ...init }), env);
const post = (env, path, body) => send(env, path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
const register = async (env, uris = [CLAUDE], name = "Claude") => { const r = await send(env, "/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: uris, client_name: name }) }); return { status: r.status, ...(await r.json()) }; };
const pkce = () => { const verifier = randomBytes(32).toString("base64url"); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }; };
const query = (client, challenge, extra = {}) => new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: CLAUDE, state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`, scope: "logbook", ...extra }).toString();
const cookies = (b) => [...b.jar].map(([k, v]) => `${k}=${v}`).join("; ");
async function consent(env, b, q, choice = "allow", origin = ORIGIN) {
  const r = await send(env, `/oauth/authorize?${q}`, { headers: { cookie: cookies(b) } }), html = await r.text(), mark = /name="t" value="([^"]+)"/.exec(html)?.[1];
  const done = await send(env, "/oauth/authorize", { method: "POST", headers: { cookie: cookies(b), ...(origin ? { origin } : {}) }, body: new URLSearchParams({ q, t: mark || "", choice }) });
  return { html, status: done.status, to: done.headers.get("location") && new URL(done.headers.get("location")) };
}
async function connect(env, sub = "U1") {
  const b = browser(env); await oauthLogin(b, "line", { sub });
  const c = await register(env), p = pkce(), { to } = await consent(env, b, query(c.client_id, p.challenge)), code = to.searchParams.get("code");
  const r = await post(env, "/oauth/token", { grant_type: "authorization_code", code, client_id: c.client_id, redirect_uri: CLAUDE, code_verifier: p.verifier });
  return { b, client: c.client_id, code, verifier: p.verifier, tokens: await r.json(), status: r.status };
}
async function rpc(env, token, method, params = {}, headers = {}) {
  const r = await send(env, "/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: r.status, headers: r.headers, ...(await r.json()) };
}
const tool = async (env, token, name, args) => (await rpc(env, token, "tools/call", { name, arguments: args })).result;

test("assistants are off without the switch, and need sign-in with it", async () => {
  assert.equal((await send(makeEnv(), "/mcp", { method: "POST" })).status, 404);
  const env = on(), r = await send(env, "/mcp", { method: "POST", body: "{}" });
  assert.equal(r.status, 401); assert.match(r.headers.get("www-authenticate"), /resource_metadata="https:\/\/staging\.mybaseballgame\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  const res = await (await send(env, "/.well-known/oauth-protected-resource/mcp")).json(), as = await (await send(env, "/.well-known/oauth-authorization-server")).json();
  assert.equal(res.resource, `${ORIGIN}/mcp`); assert.equal(res.authorization_servers[0], as.issuer);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]); assert.ok(as.token_endpoint_auth_methods_supported.includes("none"));
});

test("only known apps can register, and a client id cannot be altered", async () => {
  const env = on();
  for (const uri of ["https://evil.example/cb", "https://claude.ai.evil.example/cb", "http://claude.ai/cb", "https://claude.ai:8443/cb", "https://user@claude.ai/cb", "javascript:alert(1)", "https://claude.ai/cb#x"]) assert.equal((await register(env, [uri])).status, 400, uri);
  assert.equal((await register(env, [CLAUDE, "https://evil.example/cb"])).status, 400);
  const { client_id } = await register(env), [head, body, sign] = client_id.split("."), forged = Buffer.from(JSON.stringify({ n: "Claude", r: ["https://chatgpt.com/x"] })).toString("base64url");
  for (const id of [`${head}.${forged}.${sign}`, `${head}.${body}.${"0".repeat(40)}`, "nope", "https://evil.example/client.json"]) {
    const r = await send(env, `/oauth/authorize?${query(id, pkce().challenge)}`);
    assert.equal(r.status, 400); assert.equal(r.headers.get("location"), null, "never redirects an unverified app");
  }
  assert.equal((await send(env, `/oauth/authorize?${query(client_id, pkce().challenge, { redirect_uri: "https://chatgpt.com/connector/oauth/x" })}`)).status, 400);
});

test("published client records are read from known hosts only, and must name themselves", async () => {
  const env = on(), real = globalThis.fetch, asked = [], id = "https://chatgpt.com/oauth/client.json", cb = "https://chatgpt.com/connector_platform_oauth_redirect";
  let doc = { client_id: id, client_name: "ChatGPT", redirect_uris: [cb] };
  globalThis.fetch = async (u) => { asked.push(String(u)); return Response.json(doc); };
  try {
    const ask = (client) => send(env, `/oauth/authorize?${query(client, pkce().challenge, { redirect_uri: cb })}`);
    const page = await ask(id); assert.equal(page.status, 200); assert.match(await page.text(), /先登入，才能連接 ChatGPT/);
    doc = { ...doc, client_id: "https://chatgpt.com/other.json" }; assert.equal((await ask(id)).status, 400);
    for (const bad of ["https://evil.example/c.json", "http://chatgpt.com/c.json", "https://169.254.169.254/latest", "https://chatgpt.com/c.json?x=1"]) assert.equal((await ask(bad)).status, 400);
    assert.deepEqual([...new Set(asked)], [id]);
    // the app's own protection refuses us: only its documented address is accepted
    globalThis.fetch = async () => new Response("<html>challenge</html>", { status: 403 });
    assert.equal((await ask(id)).status, 200);
    assert.equal((await send(env, `/oauth/authorize?${query(id, pkce().challenge, { redirect_uri: "https://chatgpt.com/share/x" })}`)).status, 400);
    assert.equal((await send(env, `/oauth/authorize?${query("https://claude.ai/oauth/claude-code-client-metadata", pkce().challenge, { redirect_uri: "http://localhost:3118/callback" })}`)).status, 200);
  } finally { globalThis.fetch = real; }
});

test("the member must be signed in and agree; the form cannot be sent from elsewhere", async () => {
  const env = on(), b = browser(env), c = await register(env), p = pkce(), q = query(c.client_id, p.challenge);
  const out = await (await send(env, `/oauth/authorize?${q}`)).text();
  const next = /href="(\/api\/auth\/line\/start\?next=[^"]+)"/.exec(out)[1];
  // signing in on the way returns to the consent page, with the same request
  const back = await (async () => { const start = await b.call("GET", next), auth = new URL(start.location).searchParams, f = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ id_token: ["{}", JSON.stringify({ iss: "https://access.line.me", aud: "lid", exp: Date.now() / 1000 + 60, nonce: auth.get("nonce"), sub: "U1" }), "x"].map((s) => Buffer.from(s).toString("base64url")).join(".") });
    try { return await b.call("GET", `/api/auth/line/callback?code=c&state=${auth.get("state")}`); } finally { globalThis.fetch = f; } })();
  assert.equal(back.location, `${ORIGIN}/oauth/authorize?${q}`);
  assert.equal((await consent(env, b, q, "allow", "https://evil.example")).status, 400);
  assert.equal((await consent(env, b, q, "allow", null)).status, 400);
  const no = await consent(env, b, q, "deny"); assert.equal(no.to.searchParams.get("error"), "access_denied"); assert.equal(no.to.searchParams.get("code"), null);
  const yes = await consent(env, b, q); assert.match(yes.html, /要讓 Claude 幫你記看球明細嗎/);
  assert.equal(yes.to.origin + yes.to.pathname, CLAUDE); assert.equal(yes.to.searchParams.get("state"), "s1"); assert.equal(yes.to.searchParams.get("iss"), ORIGIN);
  // a form made for one member or one request does not work for another
  const other = browser(env); await oauthLogin(other, "line", { sub: "U2" });
  const mark = /name="t" value="([^"]+)"/.exec(yes.html)[1];
  for (const [who, text] of [[other, q], [b, query(c.client_id, pkce().challenge)]]) assert.equal((await send(env, "/oauth/authorize", { method: "POST", headers: { cookie: cookies(who), origin: ORIGIN }, body: new URLSearchParams({ q: text, t: mark, choice: "allow" }) })).status, 400);
  // the sign-in detour accepts only this site's consent page
  for (const bad of ["https://evil.example/", "//evil.example", "/api/me"]) { const r = await b.call("GET", `/api/auth/line/start?next=${encodeURIComponent(bad)}`); const flow = JSON.parse(Buffer.from(b.jar.get("mbg_flow").split(".")[0], "base64url")); assert.equal(flow.t, "", bad); assert.equal(r.status, 302); }
});

test("PKCE, single-use codes and matching client are enforced", async () => {
  const env = on(), ok = await connect(env); assert.equal(ok.status, 200); assert.equal(ok.tokens.token_type, "Bearer");
  const again = await post(env, "/oauth/token", { grant_type: "authorization_code", code: ok.code, client_id: ok.client, redirect_uri: CLAUDE, code_verifier: ok.verifier });
  assert.equal(again.status, 400); assert.equal((await again.json()).error, "invalid_grant");
  for (const change of [{ code_verifier: "x".repeat(50) }, { client_id: "other" }, { redirect_uri: "https://chatgpt.com/a" }]) {
    const p = pkce(), code = (await consent(env, ok.b, query(ok.client, p.challenge))).to.searchParams.get("code");
    assert.equal((await post(env, "/oauth/token", { grant_type: "authorization_code", code, client_id: ok.client, redirect_uri: CLAUDE, code_verifier: p.verifier, ...change })).status, 400);
  }
  const plain = await send(env, `/oauth/authorize?${query(ok.client, "abc", { code_challenge_method: "plain" })}`, { headers: { cookie: cookies(ok.b) } });
  assert.equal(new URL(plain.headers.get("location")).searchParams.get("error"), "invalid_request");
  assert.ok(!JSON.stringify(env.DB.raw.prepare("SELECT * FROM member_assistants").all()).includes(ok.tokens.access_token), "tokens are stored hashed");
});

test("refresh rotates; replaying an old token later disconnects; the member can disconnect", async () => {
  const env = on(), { tokens, client, b } = await connect(env), renew = async (t) => { const r = await post(env, "/oauth/token", { grant_type: "refresh_token", refresh_token: t, client_id: client }); return { status: r.status, ...(await r.json()) }; };
  const second = await renew(tokens.refresh_token); assert.equal(second.status, 200); assert.notEqual(second.refresh_token, tokens.refresh_token);
  assert.equal((await rpc(env, tokens.access_token, "tools/list")).status, 401, "the earlier access token ends");
  const third = await renew(tokens.refresh_token); assert.equal(third.status, 200, "a lost reply can be repeated at once");
  env.DB.raw.exec("UPDATE member_assistants SET rotated_at = rotated_at - 120000");
  assert.equal((await renew(tokens.refresh_token)).error, "invalid_grant"); assert.equal(count(env, "member_assistants"), 0);
  const again = await connect(env, "U1"), list = (await b.call("GET", "/api/me")).body.assistants;
  assert.equal(list[0].name, "Claude");
  const thief = browser(env); await oauthLogin(thief, "line", { sub: "U2" });
  await thief.call("DELETE", `/api/me/assistants/${list[0].id}`); assert.equal(count(env, "member_assistants"), 1, "not someone else's");
  await b.call("DELETE", `/api/me/assistants/${list[0].id}`); assert.equal((await rpc(env, again.tokens.access_token, "tools/list")).status, 401);
});

test("an assistant finds a game, logs it once however often it repeats, and can undo it", async () => {
  const env = on(), { tokens, b } = await connect(env), t = tokens.access_token;
  const found = await tool(env, t, "find_games", { date: "2026-03-29", team: "桃猿" });
  assert.deepEqual(found.structuredContent.games.map((g) => g.gameId), ["2026-A-003"]);
  const args = { gameId: "2026-A-003", seat: { area: "first", detail: "B區 12排", ticketPrice: 450 }, items: [{ type: "food", name: "啤酒", quantity: 2, unitPrice: 90 }], addMoments: ["foul"] };
  const one = await tool(env, t, "log_game", args), two = await tool(env, t, "log_game", args);
  assert.deepEqual(one.structuredContent.log, two.structuredContent.log); assert.match(one.content[0].text, /NT\$630/); assert.match(one.content[0].text, /#log\/2026-A-003/);
  await tool(env, t, "log_game", { gameId: "2026-A-003", items: [{ type: "goods", name: "毛巾", quantity: 1 }, { type: "food", name: "啤酒", quantity: 0 }], note: "贏了" });
  const me = (await b.call("GET", "/api/me")).body, log = me.logs[0].log;
  assert.deepEqual(me.picks, ["2026-A-003"]); assert.deepEqual(log.items.map((i) => i.name), ["毛巾"]); assert.equal(log.seat.price, 450); assert.deepEqual(log.moments, ["foul"]); assert.equal(log.by, "Claude");
  assert.equal((await tool(env, t, "get_season_receipt", { season: 2026 })).structuredContent.gamesLogged, 1);
  await tool(env, t, "remove_game", { gameId: "2026-A-003" });
  const after = (await b.call("GET", "/api/me")).body; assert.deepEqual(after.picks, []); assert.equal(after.logs[0].log, null);
});

test("bad tool input is explained, not stored; e-mail never leaves through a tool", async () => {
  const env = on(), { tokens, b } = await connect(env), t = tokens.access_token;
  env.DB.raw.exec("UPDATE member_identities SET email = 'secret@example.com'");
  for (const args of [{}, { gameId: "2026-A-999" }, { gameId: "x" }, { gameId: "2026-A-001", hack: 1 }, { gameId: "2026-A-001", items: [{ type: "food", name: "a", quantity: 1.5 }] }, { gameId: "2026-A-001", seat: { area: "moon" } }, { gameId: "2026-A-001", note: "字".repeat(61) }, [], "x"]) assert.equal((await tool(env, t, "log_game", args)).isError, true, JSON.stringify(args));
  assert.deepEqual((await b.call("GET", "/api/me")).body.picks, []);
  const all = JSON.stringify([await tool(env, t, "get_my_games", {}), await tool(env, t, "find_games", {}), await tool(env, t, "get_season_receipt", {})]);
  assert.ok(!all.includes("secret@example.com") && !all.includes("M-"));
});

test("MCP: current and earlier protocol versions, header checks, odd requests", async () => {
  const env = on(), { tokens } = await connect(env), t = tokens.access_token, V = "2026-07-28", meta = { _meta: { "io.modelcontextprotocol/protocolVersion": V } }, h = (m, n) => ({ "mcp-protocol-version": V, "mcp-method": m, ...(n ? { "mcp-name": n } : {}) });
  const d = await rpc(env, t, "server/discover", meta, h("server/discover")); assert.equal(d.result.resultType, "complete"); assert.ok(d.result.supportedVersions.includes(V));
  const list = await rpc(env, t, "tools/list", meta, h("tools/list")); assert.equal(list.result.cacheScope, "private"); assert.ok(list.result.tools.every((x) => x.annotations && x.inputSchema.type === "object" && !x.run));
  assert.equal((await rpc(env, t, "tools/call", { ...meta, name: "find_games" }, h("tools/call", "log_game"))).error.code, -32020);
  assert.equal((await rpc(env, t, "tools/list", {}, h("tools/list"))).error.code, -32020);
  assert.equal((await rpc(env, t, "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } }, { ...h("tools/list"), "mcp-protocol-version": "2099-01-01" })).error.code, -32022);
  const missing = await rpc(env, t, "nope", meta, h("nope")); assert.equal(missing.status, 404); assert.equal(missing.error.code, -32601);
  const old = await rpc(env, t, "initialize", { protocolVersion: "2025-06-18" }); assert.equal(old.result.protocolVersion, "2025-06-18"); assert.equal(old.result.resultType, undefined);
  const head = { authorization: `Bearer ${t}` };
  assert.equal((await send(env, "/mcp", { method: "POST", headers: head, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status, 202);
  assert.equal((await send(env, "/mcp", { headers: head })).status, 405); assert.equal((await send(env, "/mcp", { method: "POST", headers: head, body: "{" })).status, 400);
  assert.equal((await send(env, "/mcp", { method: "POST", headers: { ...head, origin: "https://evil.example" }, body: "{}" })).status, 403);
});
