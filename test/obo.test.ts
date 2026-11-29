import assert from "node:assert/strict";
import { test } from "node:test";
import { OboTokenExchanger, TokenExchangeError } from "../src/auth/obo.js";
import { fakeFetch, fakeJwt, json, obo, tokenUrl } from "./support.js";

const request = { sub: "auth0|user-1", subjectToken: "mcp-token", scope: "orders:read" };

function exchanger(responses: (() => Response)[], clock = { now: 1_000_000_000_000 }) {
  let i = 0;
  const downstream = fakeFetch(() => {
    const next = responses[i++];
    if (!next) throw new Error("unexpected token exchange");
    return next();
  });
  return {
    obo: new OboTokenExchanger(obo, downstream.fetch, () => clock.now),
    requests: downstream.requests,
    clock,
  };
}

test("exchanges the caller's token with the OBO request from the contract", async () => {
  const exp = Math.floor(1_000_000_000_000 / 1000) + 900;
  const { obo: exchange, requests } = exchanger([() => json(200, { access_token: fakeJwt(exp), expires_in: 900 })]);

  assert.equal(await exchange.apiToken(request), fakeJwt(exp));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, tokenUrl);
  assert.equal(requests[0]!.method, "POST");
  assert.equal(requests[0]!.headers["content-type"], "application/json");
  assert.deepEqual(requests[0]!.body, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    subject_token: "mcp-token",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    audience: "https://api.example.test",
    scope: "orders:read",
    client_id: "obo-client",
    client_secret: "obo-secret",
  });
});

test("caches per (sub, scope) until 60 s before exp", async () => {
  const start = 1_000_000_000_000;
  const exp = start / 1000 + 900;
  const { obo: exchange, requests, clock } = exchanger([
    () => json(200, { access_token: fakeJwt(exp, { n: 1 }) }),
    () => json(200, { access_token: fakeJwt(exp, { n: 2 }) }),
    () => json(200, { access_token: fakeJwt(exp, { n: 3 }) }),
    () => json(200, { access_token: fakeJwt(exp + 900, { n: 4 }) }),
  ]);

  const first = await exchange.apiToken(request);
  assert.equal(await exchange.apiToken(request), first, "same user and scope: cached");
  assert.equal(requests.length, 1);

  assert.notEqual(await exchange.apiToken({ ...request, scope: "orders:write" }), first, "other scope");
  assert.notEqual(await exchange.apiToken({ ...request, sub: "auth0|user-2" }), first, "other user");
  assert.equal(requests.length, 3);

  clock.now = start + (900 - 61) * 1000;
  assert.equal(await exchange.apiToken(request), first, "61 s before exp: still cached");
  clock.now = start + (900 - 60) * 1000;
  assert.notEqual(await exchange.apiToken(request), first, "60 s before exp: exchanged again");
  assert.equal(requests.length, 4);
});

test("falls back to expires_in when the token is not a readable JWT", async () => {
  const { obo: exchange, requests, clock } = exchanger([
    () => json(200, { access_token: "opaque-1", expires_in: 120 }),
    () => json(200, { access_token: "opaque-2", expires_in: 120 }),
  ]);
  assert.equal(await exchange.apiToken(request), "opaque-1");
  clock.now += 59_000;
  assert.equal(await exchange.apiToken(request), "opaque-1");
  clock.now += 1_000;
  assert.equal(await exchange.apiToken(request), "opaque-2");
  assert.equal(requests.length, 2);
});

test("concurrent calls share one exchange", async () => {
  const { obo: exchange, requests } = exchanger([() => json(200, { access_token: "t", expires_in: 900 })]);
  const tokens = await Promise.all([exchange.apiToken(request), exchange.apiToken(request)]);
  assert.deepEqual(tokens, ["t", "t"]);
  assert.equal(requests.length, 1);
});

test("invalidate drops the cached token", async () => {
  const { obo: exchange, requests } = exchanger([
    () => json(200, { access_token: "t1", expires_in: 900 }),
    () => json(200, { access_token: "t2", expires_in: 900 }),
  ]);
  assert.equal(await exchange.apiToken(request), "t1");
  exchange.invalidate(request.sub, request.scope);
  assert.equal(await exchange.apiToken(request), "t2");
  assert.equal(requests.length, 2);
});

async function failure(response: () => Response): Promise<TokenExchangeError> {
  const { obo: exchange } = exchanger([response]);
  const error = await exchange.apiToken(request).then(
    () => assert.fail("expected the exchange to fail"),
    (e: unknown) => e,
  );
  assert.ok(error instanceof TokenExchangeError);
  return error;
}

test("a refused subject token or grant is 'rejected' (sign in again)", async () => {
  assert.equal((await failure(() => json(400, { error: "invalid_grant" }))).kind, "rejected");
  assert.equal((await failure(() => json(403, { error: "access_denied" }))).kind, "rejected");
  assert.equal((await failure(() => json(400, { error: "invalid_request" }))).kind, "rejected", "malformed subject token");
});

test("bad client credentials or outages are 'unavailable'", async () => {
  assert.equal((await failure(() => json(401, { error: "invalid_client" }))).kind, "unavailable");
  // What Auth0 actually answers for a wrong client secret.
  assert.equal((await failure(() => json(401, { error: "access_denied" }))).kind, "unavailable");
  assert.equal((await failure(() => json(503, {}))).kind, "unavailable");
  assert.equal((await failure(() => json(200, { token_type: "Bearer" }))).kind, "unavailable");
  assert.equal(
    (
      await failure(() => {
        throw new TypeError("fetch failed");
      })
    ).kind,
    "unavailable",
  );
});

test("a failed exchange is not cached and does not leak the secret", async () => {
  const { obo: exchange, requests } = exchanger([
    () => json(400, { error: "invalid_grant", error_description: "obo-secret echoed" }),
    () => json(200, { access_token: "t", expires_in: 900 }),
  ]);
  const error = await exchange.apiToken(request).catch((e: Error) => e);
  assert.ok(error instanceof Error && !error.message.includes("obo-secret"));
  assert.equal(await exchange.apiToken(request), "t");
  assert.equal(requests.length, 2);
});
