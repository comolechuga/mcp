// Shared test fixtures: a local JWKS issuer, token signing, a scripted fetch
// for the API and Auth0, and an HTTP harness for the MCP app.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { ApiClient } from "../src/api.js";
import { createApp } from "../src/app.js";
import type { AuthChallengeMode } from "../src/auth/mode.js";
import { OboTokenExchanger } from "../src/auth/obo.js";
import { TokenVerifier } from "../src/auth/token.js";
import type { Config, OboConfig } from "../src/config.js";

export const publicUrl = "https://mcp.example.test";
export const resourceUrl = `${publicUrl}/mcp`;
export const metadataUrl = `${publicUrl}/.well-known/oauth-protected-resource/mcp`;
export const apiBaseUrl = "https://api.example.test";
export const tokenUrl = "https://auth.example.test/oauth/token";

export const obo: OboConfig = {
  tokenUrl,
  clientId: "obo-client",
  clientSecret: "obo-secret",
  audience: "https://api.example.test",
};

export interface Issuer {
  url: string;
  sign(claims?: Record<string, unknown>, options?: { exp?: string; aud?: string }): Promise<string>;
  close(): void;
}

/** Starts a JWKS server on localhost and returns a signer for its tokens. */
export async function startIssuer(): Promise<Issuer> {
  const keys = await generateKeyPair("RS256");
  const privateKey: CryptoKey = keys.privateKey;
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  const server: Server = createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [jwk] }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return {
    url,
    sign: (claims = {}, options = {}) =>
      new SignJWT({ scope: "orders:read orders:write", azp: "chatgpt-client", ...claims })
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .setIssuer(url)
        .setAudience(options.aud ?? resourceUrl)
        .setSubject("auth0|user-1")
        .setIssuedAt()
        .setExpirationTime(options.exp ?? "5m")
        .sign(privateKey),
    close: () => server.close(),
  };
}

export function testConfig(issuer: string, overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    publicUrl,
    resourceUrl,
    issuer,
    audience: resourceUrl,
    authChallengeMode: "chatgpt",
    mtlsMode: "off",
    apiBaseUrl,
    obo,
    ...overrides,
  };
}

/** An unsigned JWT-shaped string with the given `exp` (seconds). */
export function fakeJwt(exp: number, extra: Record<string, unknown> = {}): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "at+jwt" })}.${part({ exp, ...extra })}.sig`;
}

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export type Route = (request: RecordedRequest) => Response | Promise<Response>;

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * A fetch that records every request and answers from `route`. Requests are
 * matched by the test, so unexpected calls fail loudly.
 */
export function fakeFetch(route: Route) {
  const requests: RecordedRequest[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const request: RecordedRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(request);
    return route(request);
  }) as typeof fetch;
  return { fetch: fn, requests };
}

/** Starts the MCP app with the given mode and scripted downstream fetch. */
export async function withApp(
  issuer: string,
  options: { mode: AuthChallengeMode; route?: Route; config?: Partial<Config> },
  run: (url: string, requests: RecordedRequest[]) => Promise<void>,
) {
  const config = testConfig(issuer, { authChallengeMode: options.mode, ...options.config });
  const downstream = fakeFetch(
    options.route ?? ((request) => json(500, { error: "unexpected", message: `unexpected ${request.url}` })),
  );
  const deps = {
    config,
    api: new ApiClient(config.apiBaseUrl, downstream.fetch),
    obo: config.obo ? new OboTokenExchanger(config.obo, downstream.fetch) : undefined,
  };
  const server = createApp(deps, new TokenVerifier(config)).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, downstream.requests);
  } finally {
    server.close();
  }
}

export function callTool(url: string, name: string, bearer?: string, args: Record<string, unknown> = {}) {
  return rpc(url, "tools/call", { name, arguments: args }, bearer);
}

export function rpc(url: string, method: string, params: Record<string, unknown> = {}, bearer?: string) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

/** Reads the JSON-RPC result from a JSON or single-event SSE response. */
export async function rpcResult(response: Response) {
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
  return JSON.parse(json).result;
}
