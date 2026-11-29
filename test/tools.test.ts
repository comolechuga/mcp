// Tools end to end over HTTP, with Auth0 (token exchange) and the API scripted
// through a fake fetch.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ApiClient, ApiError } from "../src/api.js";
import {
  apiBaseUrl,
  callTool,
  fakeFetch,
  fakeJwt,
  json,
  metadataUrl,
  rpcResult,
  startIssuer,
  tokenUrl,
  withApp,
  type Issuer,
  type RecordedRequest,
} from "./support.js";

let issuer: Issuer;

before(async () => {
  issuer = await startIssuer();
});

after(() => {
  issuer.close();
});

const apiToken = fakeJwt(Math.floor(Date.now() / 1000) + 900, { aud: "https://api.example.test" });
const cities = ["Santiago", "Valparaíso"];

/** An order as the tools return it (camelCase). */
const order = {
  id: "o1",
  city: "Santiago",
  variety: "costina",
  quantity: 2,
  address: "Av. Siempre Viva 742",
  unitPrice: 1000,
  shippingFee: 2990,
  total: 4990,
  currency: "CLP",
  status: "pending",
  createdAt: "2026-11-29T12:00:00.000Z",
  createdBy: { clientId: "obo-client", actor: "chatgpt-client" },
};

/** The same order as the API returns it (snake_case, FastAPI defaults). */
const apiOrder = {
  id: "o1",
  city: "Santiago",
  variety: "costina",
  quantity: 2,
  address: "Av. Siempre Viva 742",
  unit_price: 1000,
  shipping_fee: 2990,
  total: 4990,
  currency: "CLP",
  status: "pending",
  created_at: "2026-11-29T12:00:00.000Z",
  created_by: { client_id: "obo-client", actor: "chatgpt-client" },
};

/** Auth0 and API happy path; `api` overrides API answers per request. */
function route(api?: (request: RecordedRequest) => Response | undefined) {
  return (request: RecordedRequest) => {
    if (request.url === tokenUrl) return json(200, { access_token: apiToken, expires_in: 900 });
    const custom = api?.(request);
    if (custom) return custom;
    if (request.url === `${apiBaseUrl}/v1/cities`) return json(200, cities);
    if (request.url === `${apiBaseUrl}/v1/orders` && request.method === "POST") return json(201, apiOrder);
    if (request.url.startsWith(`${apiBaseUrl}/v1/orders`)) return json(200, [apiOrder]);
    return json(500, { detail: "unexpected" });
  };
}

const orderArgs = { city: "santiago", variety: "costina", quantity: 2, address: "Av. Siempre Viva 742" };

test("list_lettuce_orders exchanges the token with its scope and calls the API with it", async () => {
  await withApp(issuer.url, { mode: "chatgpt", route: route() }, async (url, requests) => {
    const callerToken = await issuer.sign();
    const result = await rpcResult(await callTool(url, "list_lettuce_orders", callerToken, { status: "pending" }));
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent.orders, [order]);

    const [exchange, api] = requests;
    assert.equal(exchange!.url, tokenUrl);
    assert.equal((exchange!.body as Record<string, unknown>).subject_token, callerToken);
    assert.equal((exchange!.body as Record<string, unknown>).scope, "orders:read");
    assert.equal(api!.url, `${apiBaseUrl}/v1/orders?status=pending`);
    assert.equal(api!.headers.authorization, `Bearer ${apiToken}`, "API token, never the caller's token");
  });
});

test("create_lettuce_order posts to the API with an orders:write token", async () => {
  await withApp(issuer.url, { mode: "chatgpt", route: route() }, async (url, requests) => {
    const result = await rpcResult(await callTool(url, "create_lettuce_order", await issuer.sign(), orderArgs));
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.order.id, "o1");
    assert.equal((requests[0]!.body as Record<string, unknown>).scope, "orders:write");
    assert.equal(requests[1]!.method, "POST");
    assert.deepEqual(requests[1]!.body, orderArgs);
  });
});

test("exchanged tokens are reused across calls", async () => {
  await withApp(issuer.url, { mode: "chatgpt", route: route() }, async (url, requests) => {
    const callerToken = await issuer.sign();
    await callTool(url, "list_lettuce_orders", callerToken);
    await callTool(url, "list_lettuce_orders", callerToken);
    assert.deepEqual(
      requests.map((r) => r.url),
      [tokenUrl, `${apiBaseUrl}/v1/orders`, `${apiBaseUrl}/v1/orders`],
    );
  });
});

test("chatgpt mode: API 403 maps to the _meta challenge and drops the cached token", async () => {
  const forbidden = (r: RecordedRequest) =>
    r.url.startsWith(`${apiBaseUrl}/v1/orders`) ? json(403, { detail: "Not enough permissions" }) : undefined;
  await withApp(issuer.url, { mode: "chatgpt", route: route(forbidden) }, async (url, requests) => {
    const callerToken = await issuer.sign();
    const response = await callTool(url, "list_lettuce_orders", callerToken);
    assert.equal(response.status, 200);
    const result = await rpcResult(response);
    assert.equal(result.isError, true);
    const challenge = result._meta["mcp/www_authenticate"][0] as string;
    assert.ok(challenge.startsWith(`Bearer resource_metadata="${metadataUrl}"`));
    assert.match(challenge, /error="insufficient_scope".*scope="orders:read"/);

    await callTool(url, "list_lettuce_orders", callerToken);
    assert.equal(requests.filter((r) => r.url === tokenUrl).length, 2, "exchanged again after the 403");
  });
});

test("chatgpt mode: API 401 maps to the _meta challenge", async () => {
  const unauthorized = (r: RecordedRequest) =>
    r.method === "POST" && r.url === `${apiBaseUrl}/v1/orders` ? json(401, { detail: "Could not validate credentials" }) : undefined;
  await withApp(issuer.url, { mode: "chatgpt", route: route(unauthorized) }, async (url) => {
    const result = await rpcResult(await callTool(url, "create_lettuce_order", await issuer.sign(), orderArgs));
    assert.equal(result.isError, true);
    assert.match(result._meta["mcp/www_authenticate"][0], /scope="orders:write"/);
  });
});

test("chatgpt mode: a rejected exchange maps to the _meta challenge", async () => {
  const rejected = (r: RecordedRequest) => (r.url === tokenUrl ? json(403, { error: "access_denied" }) : route()(r));
  await withApp(issuer.url, { mode: "chatgpt", route: rejected }, async (url, requests) => {
    const result = await rpcResult(await callTool(url, "list_lettuce_orders", await issuer.sign()));
    assert.equal(result.isError, true);
    assert.match(result._meta["mcp/www_authenticate"][0], /scope="orders:read"/);
    assert.equal(requests.length, 1, "no API call without an API token");
  });
});

test("an exchange outage is a plain tool error, not a challenge", async () => {
  const down = (r: RecordedRequest) => (r.url === tokenUrl ? json(401, { error: "invalid_client" }) : route()(r));
  await withApp(issuer.url, { mode: "chatgpt", route: down }, async (url) => {
    const result = await rpcResult(await callTool(url, "list_lettuce_orders", await issuer.sign()));
    assert.equal(result.isError, true);
    assert.equal(result._meta, undefined);
    assert.match(result.content[0].text, /unavailable/);
  });
});

test("order tools fail closed when OBO is not configured", async () => {
  await withApp(issuer.url, { mode: "chatgpt", config: { obo: undefined } }, async (url, requests) => {
    const result = await rpcResult(await callTool(url, "list_lettuce_orders", await issuer.sign()));
    assert.equal(result.isError, true);
    assert.equal(result._meta, undefined);
    assert.equal(requests.length, 0);
  });
});

test("mcp-spec mode: API 403 is a tool error (the HTTP status is already 200)", async () => {
  const forbidden = (r: RecordedRequest) =>
    r.url.startsWith(`${apiBaseUrl}/v1/orders`) ? json(403, { detail: "Not enough permissions" }) : undefined;
  await withApp(issuer.url, { mode: "mcp-spec", route: route(forbidden) }, async (url) => {
    const response = await callTool(url, "list_lettuce_orders", await issuer.sign());
    assert.equal(response.status, 200);
    const result = await rpcResult(response);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Sign in again/);
  });
});

test("unknown city keeps the archived tool error, for prices and orders", async () => {
  const unknown = (r: RecordedRequest) =>
    r.url.includes("/v1/prices") || (r.method === "POST" && r.url.endsWith("/v1/orders"))
      ? json(404, { detail: 'Unknown city "Gotham".' })
      : undefined;
  await withApp(issuer.url, { mode: "chatgpt", route: route(unknown) }, async (url) => {
    const expected = '"Gotham" is not a supported city. Supported cities: Santiago, Valparaíso.';
    const prices = await rpcResult(await callTool(url, "get_lettuce_prices", undefined, { city: "Gotham" }));
    assert.equal(prices.isError, true);
    assert.equal(prices.content[0].text, expected);
    const created = await rpcResult(
      await callTool(url, "create_lettuce_order", await issuer.sign(), { ...orderArgs, city: "Gotham" }),
    );
    assert.equal(created.content[0].text, expected);
  });
});

test("API outage on the public tool is a tool error", async () => {
  await withApp(issuer.url, { mode: "chatgpt", route: () => json(503, {}) }, async (url) => {
    const result = await rpcResult(await callTool(url, "get_lettuce_prices", undefined, { city: "Santiago" }));
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /unavailable/);
  });
});

// ApiClient on its own.

test("ApiClient encodes the city and sends no token to public routes", async () => {
  const downstream = fakeFetch(() =>
    json(200, { city: "Viña del Mar", currency: "CLP", prices: [{ variety: "morada", unit_price: 1500 }] }),
  );
  const prices = await new ApiClient(apiBaseUrl, downstream.fetch).prices("viña del mar");
  assert.equal(prices.city, "Viña del Mar");
  assert.deepEqual(prices.prices, [{ variety: "morada", unitPrice: 1500 }]);
  assert.equal(downstream.requests[0]!.url, `${apiBaseUrl}/v1/prices?city=vi%C3%B1a+del+mar`);
  assert.equal(downstream.requests[0]!.headers.authorization, undefined);
});

test("ApiClient turns FastAPI error bodies into ApiError", async () => {
  const validation = fakeFetch(() =>
    json(422, {
      detail: [{ type: "less_than_equal", loc: ["body", "quantity"], msg: "Input should be less than or equal to 50" }],
    }),
  );
  const error = await new ApiClient(apiBaseUrl, validation.fetch)
    .createOrder("t", { city: "Santiago", variety: "costina", quantity: 51, address: "Somewhere 1" })
    .catch((e: unknown) => e);
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 422);
  assert.equal(error.detail, "quantity: Input should be less than or equal to 50");

  const notFound = fakeFetch(() => json(404, { detail: "Order not found" }));
  const missing = await new ApiClient(apiBaseUrl, notFound.fetch).listOrders("t").catch((e: unknown) => e);
  assert.ok(missing instanceof ApiError);
  assert.equal(missing.detail, "Order not found");
});

test("ApiClient maps orders to the tool schema, without a null actor", async () => {
  const downstream = fakeFetch(() =>
    json(200, [{ ...apiOrder, created_by: { client_id: "spa", actor: null } }]),
  );
  const [mapped] = await new ApiClient(apiBaseUrl, downstream.fetch).listOrders("t");
  assert.deepEqual(mapped, { ...order, createdBy: { clientId: "spa" } });
});

test("ApiClient rejects responses that break the contract", async () => {
  const downstream = fakeFetch(() => json(200, [{ id: 1 }]));
  await assert.rejects(new ApiClient(apiBaseUrl, downstream.fetch).listOrders("t"));
});
