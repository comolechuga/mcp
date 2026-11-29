# Authentication: ChatGPT vs the MCP spec

The comolechuga MCP has one public tool and three tools that need sign-in. This
page explains how the server tells a client to sign in or grant more scopes, why
the ChatGPT method differs from the MCP spec, how the server gets a token for
the API, and what has been verified in practice.

Code: `src/auth/`, starting at `mode.ts`. This design was carried over from the
archived `public-chatgpt-app` server; only the data access changed.

## Two challenge mechanisms

A client learns that it must run OAuth from a *challenge*: an RFC 6750
`Bearer` value with `resource_metadata`, `error` and `scope`. ChatGPT and the
MCP spec deliver it in different ways, and one response cannot carry both. A
challenge is either an HTTP error or a successful JSON-RPC response.

| | ChatGPT ([Apps SDK](https://developers.openai.com/apps-sdk/build/auth)) | MCP spec ([2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)) |
|---|---|---|
| Protected tool, no token | HTTP 200, tool result `isError: true` | HTTP 401 |
| Token lacks a scope | HTTP 200, tool result `isError: true` | HTTP 403 `insufficient_scope` |
| Challenge location | `_meta["mcp/www_authenticate"]` in the tool result | `WWW-Authenticate` response header |
| `error` param with no token | Required (`insufficient_scope` in OpenAI's example) | Omitted (RFC 6750 section 3.1) |
| Per-tool auth declaration | `securitySchemes` (`noauth`, `oauth2` + scopes) | Not defined, auth is per HTTP request |

`AUTH_CHALLENGE_MODE` selects one of them:

- `chatgpt` (default, production): `src/auth/chatgpt.ts`. The tool handler
  returns the challenge as a tool error.
- `mcp-spec` (local, MCP Inspector): `src/auth/mcp-spec.ts`. Express middleware
  rejects protected `tools/call` requests before MCP dispatch.

Both modes behave the same in these cases:

- Invalid or expired tokens get HTTP 401 `invalid_token`.
- Public tools and non-tool requests (`initialize`, `tools/list`) work without a token.
- Every tool publishes `securitySchemes`. Spec clients ignore them.
- Tool access rules are defined once, in `src/auth/access.ts`.
- The tool handler checks access on every call.

### Why production uses `chatgpt`

OpenAI documents the tool result challenge as the trigger for its per-tool
account linking UI: "This `WWW-Authenticate` payload is what actually triggers
the tool-level OAuth UI". OpenAI mentions HTTP 401 for re-authorization only in
general terms and never mentions 403.

In the mixed setup, a public tool plus protected tools, the tool result is the
only documented path. We have not tested how ChatGPT reacts to HTTP 401 or 403
on a `tools/call`.

### Why `mcp-spec` exists

Spec clients such as the MCP Inspector start OAuth only from an HTTP 401 or 403.
They ignore a tool error with `_meta`. The `mcp-spec` mode lets us test the full
OAuth flow locally without ChatGPT.

## Calling the API: On-Behalf-Of token exchange

The MCP holds no data. Protected tools never forward the caller's token to the
API. After the local check passes, `src/auth/obo.ts` exchanges it at Auth0
(RFC 8693, `POST {issuer}oauth/token`, JSON body) for an API token:

| Field | Value |
|---|---|
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token` / `subject_token_type` | the caller's token / `urn:ietf:params:oauth:token-type:access_token` |
| `requested_token_type` | `urn:ietf:params:oauth:token-type:access_token` |
| `audience` | `https://api.comolechuga.cl` |
| `scope` | only the tool's scope (`orders:read` or `orders:write`) |
| `client_id`, `client_secret` | the OBO Custom API client (`OBO_CLIENT_ID`, `OBO_CLIENT_SECRET`) |

The OBO client is a Custom API client tied to the MCP resource server
(`resource_server_identifier`), so Auth0 accepts only subject tokens issued for
this MCP. There is one per resource server: production
(`https://mcp.comolechuga.cl/mcp`) and local (`http://localhost:8080/mcp`).

Verified on this tenant (2026-11-29): the result has `aud` = the API, the same
`sub`, `client_id` = the OBO client, and
`act: { sub: <OBO client>, act: { sub: <original client> } }`. There is no
refresh token, and `expires_in` is the API's token lifetime (900 s).

Exchanged tokens are cached in memory per `(sub, scope)` until 60 s before
`exp`. Concurrent calls share one exchange.

Failures:

| What happened | Tool result |
|---|---|
| Auth0 refuses the exchange with a 4xx other than 401 (`invalid_grant`, `invalid_request` for a bad subject token, 403 `access_denied`) | The sign-in challenge |
| API answers 401 or 403 | The sign-in challenge; the cached token is dropped |
| Bad OBO credentials (Auth0 answers 401 `access_denied`), `invalid_client`, Auth0 5xx, network error, OBO not configured | Plain tool error ("unavailable") |
| API 404 from `/v1/prices` or `POST /v1/orders` (the API returns 404 there only for an unknown city) | The unknown city error, with the API's city list |
| API 422 when creating an order | "The order was not accepted", with the API's validation `detail` |

In `chatgpt` mode "the sign-in challenge" is the usual `_meta["mcp/www_authenticate"]`
tool error. In `mcp-spec` mode the HTTP response has already started when the
tool runs, so it is a plain tool error; sign in again with `--relogin`.

## Scopes in the challenge

- The challenge `scope` lists every scope the called tool needs. When a request
  calls several tools, they all go into one challenge, so there is one
  authorization round trip.
- It does not repeat the scopes the client already holds. The 2026-07-28 spec
  makes merging them a client responsibility: "computing the union of the
  client's previously requested scope set and the scopes from the current
  challenge". OpenAI does not say whether ChatGPT does this.
- `scopes_supported` in the protected resource metadata lists every scope.
  The 2026 spec says it should be "the minimal set of scopes necessary for
  basic functionality", with the rest requested through step-up.

## ChatGPT setup

- When creating the app, pick the auth method **"OAuth + No auth"**. With plain
  "OAuth", ChatGPT links the account at creation. With "OAuth + No auth", the
  public tool works right away, and linking happens the first time a protected
  tool returns the challenge.
- ChatGPT registers through a Client ID Metadata Document
  (`https://chatgpt.com/oauth/client.json`). Auth0 creates a dynamic
  third-party client for it (`tpc_…`), which gets the MCP resource server's
  default third-party grant (`infra/auth0.tf`).

## Verified behaviour

**Production, this server (2026-11-29).** The full evidence is in
[platform/docs/verification.md](https://github.com/comolechuga/platform/blob/main/docs/verification.md).

- The public tool runs without sign-in. The first protected tool returns the
  `_meta` challenge, and ChatGPT shows the sign-in prompt ("OAuth + No auth").
- After sign-in, the order tools work through OBO. The API records
  `client_id` = the OBO client and an `act` chain ending at
  `https://chatgpt.com/oauth/client.json`. A repeated call reuses the cached
  exchanged token.
- ChatGPT requested every advertised scope at sign-in, not only the scope of
  the tool that triggered it. The same happened with the MCP Inspector (below).
- Production accepts only ChatGPT's client certificate (`MTLS_MODE=enforce`).
  `curl` and the MCP Inspector get 403, and the protected resource metadata
  stays public.
- Each reconnect starts with ChatGPT probes (`aiohttp`) that send no `Accept`
  header and get 406, plus one 400 before the first successful call. Both are
  expected and harmless.

**Local, `mcp-spec` mode, MCP Inspector CLI 2.17.0**

- `list_lettuce_orders` without a token returns 401 with
  `scope="orders:read"`.
- The Inspector then discovers both metadata documents, registers through DCR,
  opens the browser, gets a token, and retries successfully.
- The Inspector requested every scope in `scopes_supported`
  (`orders:read orders:write offline_access`), not only the challenge scope.
  Because of that, the 403 step-up path never triggers. It is covered only by
  unit tests.
- Each Inspector DCR registration creates an Auth0 client that counts toward
  the dynamic client limit.

```sh
# .env: AUTH_CHALLENGE_MODE=mcp-spec, then npm run dev or docker compose up
MCP_AUTO_OPEN_ENABLED=true npx @modelcontextprotocol/inspector --cli \
  http://localhost:8080/mcp --transport http \
  --method tools/call --tool-name list_lettuce_orders --oauth-debug
```

`MCP_AUTO_OPEN_ENABLED=true` is needed when stdin is not a TTY. Use `--relogin`
to discard the stored token.

## Open questions

- Does ChatGPT honour HTTP 401 or 403 on `tools/call` in "OAuth + No auth" mode?
  If it does, `mcp-spec` could become the only mode.
- ChatGPT requests all advertised scopes at the first sign-in. Would
  advertising only `orders:read` in `scopes_supported` make it request
  `orders:write` later through step-up? When it re-authorizes, does it merge
  the scopes it already holds, as the MCP specification asks?
- Does Auth0 OBO refuse a scope that the subject token does not carry? This
  is not verified; see the verification page.
