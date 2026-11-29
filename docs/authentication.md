# Authentication

How a client signs in to this MCP server, and how the server calls the API as
that user.

## Sign-in for the whole server

Every request to `/mcp` needs an Auth0 access token for this server
(`aud = https://mcp.comolechuga.cl/mcp`) carrying `orders:read` and
`orders:write`. FastMCP's `RemoteAuthProvider` enforces it before any MCP
message is handled, following the MCP specification:

| Request | Response |
|---|---|
| No token | `401`, `WWW-Authenticate: Bearer resource_metadata="https://mcp.comolechuga.cl/.well-known/oauth-protected-resource/mcp"` |
| Invalid, expired or foreign token | `401`, `Bearer error="invalid_token", ...` |
| Valid token without both scopes | `403`, `Bearer error="insufficient_scope", ...` |
| `GET /.well-known/oauth-protected-resource/mcp` | RFC 9728 metadata: `resource`, the Auth0 issuer as authorization server, `scopes_supported = [orders:read, orders:write]` |

The client then discovers Auth0 from the metadata, registers itself (ChatGPT
with its Client ID Metadata Document `https://chatgpt.com/oauth/client.json`,
the Inspector with dynamic registration), runs the authorization code flow with
PKCE and `resource=https://mcp.comolechuga.cl/mcp`, and retries. Auth0 gives
every third-party client the resource server's default grant
(`infra/auth0.tf`).

There is one implementation for every client: no per-tool `securitySchemes`,
no `_meta["mcp/www_authenticate"]` tool errors, no challenge modes. In ChatGPT
the app is created with the auth method **"OAuth"**, so the account is linked
when the app is connected.

### Why not public tools

The first version, kept at the `poc-v1-typescript` tag, had a public price tool
and linked the account on the first protected tool. That needed two challenge
mechanisms, ChatGPT's tool-result challenge and the specification's HTTP 401,
because one response cannot carry both. It saved little: ChatGPT requests
every advertised scope at sign-in anyway, so incremental authorization only
changed *when* the account was linked. FastMCP's authorization is for the whole
server, and its per-component rules hide components instead of challenging,
so the simpler model also fits the framework.

## Calling the API: On-Behalf-Of token exchange

The caller's token is never forwarded to the API (the MCP specification
forbids token passthrough). Each tool exchanges it at Auth0
(`app/obo.py`):

```
POST https://comolechuga-dev.us.auth0.com/oauth/token
grant_type=urn:ietf:params:oauth:grant-type:token-exchange
subject_token=<caller's token>  subject_token_type=...:access_token
requested_token_type=...:access_token
audience=https://api.comolechuga.cl  scope=<the tool's scope>
client_id, client_secret  (the OBO Custom API client)
```

- The API token keeps the user's `sub`, has `client_id` = the OBO client and
  `act: {sub: <OBO client>, act: {sub: <ChatGPT's client>}}`, which the API
  logs and stores on orders.
- Tokens are cached in memory per `(sub, scope)` until 60 s before expiry, and
  concurrent calls share one exchange.
- `get_lettuce_prices` also sends a token, the read token shared with
  `list_lettuce_orders`. `GET /v1/prices` is public, but with a token the API
  records who searched.

Failures:

| What happened | Tool result |
|---|---|
| Auth0 refuses the exchange with a 4xx other than 401 (`invalid_grant`, `access_denied`, ...) | "Sign in again" |
| API answers 401 or 403 | "Sign in again"; the cached token is dropped |
| Bad OBO credentials (Auth0 answers 401), Auth0 5xx, network error, OBO not configured | "Unavailable" |
| API 404 from `/v1/prices` or `POST /v1/orders` | Unknown city, with the API's city list |
| API 422 from `POST /v1/orders` | "The order was not accepted", with the validation detail |

A tool cannot answer with an HTTP challenge once the MCP message is being
handled, so a refused downstream token is a tool error asking to sign in
again. In practice it does not happen: the server only accepts tokens with
both scopes, and the OBO client is granted both.

## Local development

`http://localhost:8080/mcp` is a separate Auth0 resource server with its own
OBO client, so a local token is useless in production. See the README for the
Inspector commands.
