import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { authorizeTool } from "../src/auth/guard.js";
import { TokenVerifier } from "../src/auth/token.js";
import {
  callTool,
  json,
  metadataUrl,
  resourceUrl,
  rpc,
  rpcResult,
  startIssuer,
  testConfig,
  withApp,
  type Issuer,
  type Route,
} from "./support.js";

let issuer: Issuer;

before(async () => {
  issuer = await startIssuer();
});

after(() => {
  issuer.close();
});

const config = () => testConfig(issuer.url);

test("accepts a valid token and extracts scopes and subject", async () => {
  const info = await new TokenVerifier(config()).verify(await issuer.sign());
  assert.deepEqual(info.scopes.sort(), ["orders:read", "orders:write"]);
  assert.equal(info.clientId, "chatgpt-client");
  assert.equal(info.extra?.sub, "auth0|user-1");
});

test("merges Auth0 RBAC permissions into scopes", async () => {
  const info = await new TokenVerifier(config()).verify(
    await issuer.sign({ scope: "openid", permissions: ["orders:read"] }),
  );
  assert.deepEqual(info.scopes.sort(), ["openid", "orders:read"]);
});

test("rejects a token for another audience", async () => {
  await assert.rejects(new TokenVerifier(config()).verify(await issuer.sign({}, { aud: "https://api.example.test" })));
});

test("rejects an expired token", async () => {
  await assert.rejects(new TokenVerifier(config()).verify(await issuer.sign({}, { exp: "-1m" })));
});

test("reads the RFC 9068 client_id claim", async () => {
  const info = await new TokenVerifier(config()).verify(
    await issuer.sign({ azp: undefined, client_id: "https://chatgpt.com/oauth/client.json" }),
  );
  assert.equal(info.clientId, "https://chatgpt.com/oauth/client.json");
});

const orderArgs = { city: "Santiago", variety: "costina", quantity: 1, address: "Av. Siempre Viva 742" };

const pricesRoute: Route = (request) =>
  request.url === "https://api.example.test/v1/prices?city=Santiago"
    ? json(200, { city: "Santiago", currency: "CLP", prices: [{ variety: "costina", unit_price: 1000 }] })
    : json(500, { detail: "unexpected" });

test("authorizeTool rejects a token without the needed scope", async () => {
  const info = await new TokenVerifier(config()).verify(await issuer.sign({ scope: "orders:read" }));
  assert.ok("error" in authorizeTool(config(), "create_lettuce_order", info));
  assert.ok("user" in authorizeTool(config(), "list_lettuce_orders", info));
});

// End-to-end over HTTP, one block per challenge mode. See src/auth/mode.ts.

test("both modes: tools/list publishes securitySchemes without a token", async () => {
  for (const mode of ["chatgpt", "mcp-spec"] as const) {
    await withApp(issuer.url, { mode }, async (url) => {
      const response = await rpc(url, "tools/list");
      assert.equal(response.status, 200, mode);
      const tools = Object.fromEntries(
        (await rpcResult(response)).tools.map((t: { name: string; _meta: unknown }) => [t.name, t._meta]),
      );
      assert.deepEqual(tools, {
        get_lettuce_prices: { securitySchemes: [{ type: "noauth" }] },
        create_lettuce_order: { securitySchemes: [{ type: "oauth2", scopes: ["orders:write"] }] },
        list_lettuce_orders: { securitySchemes: [{ type: "oauth2", scopes: ["orders:read"] }] },
        whoami: { securitySchemes: [{ type: "oauth2", scopes: [] }], "openai/profile": true },
      });
    });
  }
});

test("both modes: public tool works without a token and sends none to the API", async () => {
  for (const mode of ["chatgpt", "mcp-spec"] as const) {
    await withApp(issuer.url, { mode, route: pricesRoute }, async (url, requests) => {
      const response = await callTool(url, "get_lettuce_prices", undefined, { city: "Santiago" });
      assert.equal(response.status, 200, mode);
      assert.equal((await rpcResult(response)).structuredContent.city, "Santiago", mode);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.headers.authorization, undefined);
    });
  }
});

test("both modes: invalid token gets HTTP 401 invalid_token", async () => {
  for (const mode of ["chatgpt", "mcp-spec"] as const) {
    await withApp(issuer.url, { mode }, async (url) => {
      const response = await callTool(url, "get_lettuce_prices", "not-a-jwt", { city: "Santiago" });
      assert.equal(response.status, 401, mode);
      assert.match(response.headers.get("www-authenticate")!, /error="invalid_token"/, mode);
    });
  }
});

test("chatgpt mode: missing token is a tool error with _meta challenge, HTTP 200", async () => {
  await withApp(issuer.url, { mode: "chatgpt" }, async (url, requests) => {
    const response = await callTool(url, "create_lettuce_order", undefined, orderArgs);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("www-authenticate"), null);
    const result = await rpcResult(response);
    assert.equal(result.isError, true);
    const challenge = result._meta["mcp/www_authenticate"][0] as string;
    assert.ok(challenge.startsWith(`Bearer resource_metadata="${metadataUrl}"`));
    assert.match(challenge, /error="insufficient_scope"/);
    assert.match(challenge, /error_description="/);
    assert.match(challenge, /scope="orders:write"/);
    assert.equal(requests.length, 0, "no exchange or API call without a token");
  });
});

test("chatgpt mode: missing scope is a tool error with _meta challenge, HTTP 200", async () => {
  await withApp(issuer.url, { mode: "chatgpt" }, async (url, requests) => {
    const response = await callTool(url, "create_lettuce_order", await issuer.sign({ scope: "orders:read" }), orderArgs);
    assert.equal(response.status, 200);
    const result = await rpcResult(response);
    assert.equal(result.isError, true);
    assert.match(result._meta["mcp/www_authenticate"][0], /error="insufficient_scope".*scope="orders:write"/);
    assert.equal(requests.length, 0);
  });
});

test("mcp-spec mode: missing token gets HTTP 401 with scope and no error", async () => {
  await withApp(issuer.url, { mode: "mcp-spec" }, async (url) => {
    const response = await callTool(url, "list_lettuce_orders");
    assert.equal(response.status, 401);
    assert.equal(
      response.headers.get("www-authenticate"),
      `Bearer resource_metadata="${metadataUrl}", scope="orders:read"`,
    );
  });
});

test("mcp-spec mode: missing scope gets HTTP 403 insufficient_scope", async () => {
  await withApp(issuer.url, { mode: "mcp-spec" }, async (url) => {
    const response = await callTool(url, "create_lettuce_order", await issuer.sign({ scope: "orders:read" }), orderArgs);
    assert.equal(response.status, 403);
    const challenge = response.headers.get("www-authenticate")!;
    assert.match(challenge, /error="insufficient_scope"/);
    assert.match(challenge, /scope="orders:write"/);
    assert.match(challenge, new RegExp(`resource_metadata="${metadataUrl}"`));
  });
});

test("mcp-spec mode: a token with the needed scopes reaches the tool", async () => {
  await withApp(issuer.url, { mode: "mcp-spec" }, async (url, requests) => {
    const response = await callTool(url, "whoami", await issuer.sign({ scope: "openid" }));
    assert.equal(response.status, 200);
    assert.equal((await rpcResult(response)).structuredContent.id, "auth0|user-1");
    assert.equal(requests.length, 0, "whoami is answered locally");
  });
});

test("serves RFC 9728 metadata only at the path derived from /mcp", async () => {
  await withApp(issuer.url, { mode: "chatgpt" }, async (url) => {
    const origin = new URL(url).origin;
    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(metadata.status, 200);
    assert.deepEqual(await metadata.json(), {
      resource: resourceUrl,
      authorization_servers: [issuer.url],
      scopes_supported: ["orders:read", "orders:write"],
      bearer_methods_supported: ["header"],
    });
    for (const path of ["/", "/.well-known/oauth-protected-resource", "/mcp/", "/sse"]) {
      assert.equal((await fetch(`${origin}${path}`)).status, 404, path);
    }
    assert.equal((await fetch(url)).status, 405);
  });
});
