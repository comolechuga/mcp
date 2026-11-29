# comolechuga MCP

MCP server at `https://mcp.comolechuga.cl/mcp` that lets ChatGPT search
lettuce prices and manage the signed-in user's orders. It holds no data: every
tool calls the [lettuce API](https://github.com/comolechuga/api)
(`https://api.comolechuga.cl`). The repository contracts live in
[`platform/docs/contracts.md`](https://github.com/comolechuga/platform/blob/main/docs/contracts.md)
(sections 7 and 9 for this service).

## Tools

| Tool | Auth | Purpose | API call |
|---|---|---|---|
| `get_lettuce_prices` | `noauth` | Search lettuce prices by city | `GET /v1/prices?city=`, no token |
| `list_lettuce_orders` | `oauth2`, `orders:read` | List the user's orders | `GET /v1/orders`, OBO token |
| `create_lettuce_order` | `oauth2`, `orders:write` | Create an order | `POST /v1/orders`, OBO token |
| `whoami` | `oauth2` | Account profile | None, returns the token's `sub` |

## Architecture

```
ChatGPT ── Bearer aud=https://mcp.comolechuga.cl/mcp ──▶ mcp ── Bearer aud=https://api.comolechuga.cl ──▶ api
                                                          │
                                                          └── OBO token exchange (RFC 8693) ──▶ Auth0
```

- **Authentication of the caller.** JWTs from the Auth0 tenant
  `comolechuga-dev`, audience `https://mcp.comolechuga.cl/mcp` (RS256, JWKS).
  RFC 9728 metadata is served only at
  `/.well-known/oauth-protected-resource/mcp`. Only `POST /mcp` is the MCP
  endpoint (stateless Streamable HTTP). Every other path returns 404.
- **Only ChatGPT can connect in production (mTLS).** ChatGPT presents an
  OpenAI-managed client certificate. The platform's MCP edge validates its
  chain against OpenAI's CAs and forwards the verdict in `X-Client-Cert-*`
  headers. `src/auth/client-cert.ts` also requires the SAN dnsName
  `mtls.prod.connectors.openai.com`. With `MTLS_MODE=enforce` (production)
  anything else gets 403, except `/.well-known/openai-apps-challenge` and the
  protected resource metadata. `observe` only logs, and `off` (the default)
  is for local development. As a result the MCP Inspector cannot reach
  production; debug production from the logs (`client certificate check`
  lines).
- **Two challenge modes**, selected by `AUTH_CHALLENGE_MODE`: `chatgpt`
  (production: HTTP 200 tool error with `_meta["mcp/www_authenticate"]`) and
  `mcp-spec` (local: HTTP 401/403 with `WWW-Authenticate`). Each tool declares
  `securitySchemes`. See `src/auth/mode.ts` and
  [docs/authentication.md](docs/authentication.md).
- **No token passthrough.** Protected tools exchange the caller's token at
  Auth0 for an API token with only the tool's scope (`src/auth/obo.ts`).
  Tokens are cached in memory per `(sub, scope)` until 60 s before `exp`.
  The API enforces scopes and ownership again. API 401/403 responses and
  refused exchanges become the tool's sign-in challenge.

Code map:

| Path | |
|---|---|
| `src/auth/access.ts` | Tool access rules (single source of truth) and `securitySchemes` |
| `src/auth/mode.ts`, `chatgpt.ts`, `mcp-spec.ts`, `guard.ts` | Challenge modes |
| `src/auth/token.ts` | Token verification, RFC 9728 metadata |
| `src/auth/obo.ts` | On-Behalf-Of exchange and token cache |
| `src/api.ts` | API client and response schemas |
| `src/tools.ts` | MCP tools |
| `infra/` | Cloud Run, Auth0 resource servers, OBO clients and grants, Secret Manager |

## Configuration

| Variable | Description |
|---|---|
| `PORT` | Listen port. Defaults to `8080`. |
| `PUBLIC_URL` | Public origin. The OAuth resource is `$PUBLIC_URL/mcp`. Defaults to `http://localhost:$PORT`. |
| `AUTH0_ISSUER` | Auth0 issuer with trailing slash. Empty disables protected tools. |
| `AUTH0_AUDIENCE` | Expected token audience. Defaults to `$PUBLIC_URL/mcp`. |
| `AUTH_CHALLENGE_MODE` | `chatgpt` (default) or `mcp-spec`. |
| `MTLS_MODE` | `off` (default), `observe` or `enforce`. Checks the ChatGPT client certificate verdict from the MCP edge. |
| `API_BASE_URL` | Lettuce API. Defaults to `https://api.comolechuga.cl`. |
| `API_AUDIENCE` | Audience requested in the exchange. Defaults to `https://api.comolechuga.cl`. |
| `OBO_CLIENT_ID`, `OBO_CLIENT_SECRET` | On-Behalf-Of client. Without them the order tools return an error. |

## Local development

The MCP runs alone on `http://localhost:8080/mcp` and calls the production API
by default. Auth0 has a separate resource server (`http://localhost:8080/mcp`)
and OBO client for it, so local tokens and secrets never work against
production.

1. Create `.env` and fill in the local OBO client. The secret is a sensitive
   Terraform output (reading it needs access to the state bucket):

   ```sh
   cp .env.example .env
   cd infra && terraform init
   terraform output -raw obo_local_client_id       # OBO_CLIENT_ID
   terraform output -raw obo_local_client_secret   # OBO_CLIENT_SECRET
   ```

2. Start the server with either:

   ```sh
   npm install && npm run dev     # hot reload, reads .env
   docker compose up --build      # same, in a container
   ```

3. Call it with the MCP Inspector CLI. `.env.example` sets
   `AUTH_CHALLENGE_MODE=mcp-spec`, so a protected tool answers HTTP 401 and
   the Inspector runs OAuth (DCR, browser login, retry):

   ```sh
   npx @modelcontextprotocol/inspector --cli http://localhost:8080/mcp \
     --transport http --method tools/call --tool-name get_lettuce_prices --tool-arg city=Santiago

   MCP_AUTO_OPEN_ENABLED=true npx @modelcontextprotocol/inspector --cli \
     http://localhost:8080/mcp --transport http \
     --method tools/call --tool-name list_lettuce_orders
   ```

   `MCP_AUTO_OPEN_ENABLED=true` opens the browser when stdin is not a TTY. Add
   `--relogin` to discard the stored token. Each Inspector registration creates
   an Auth0 dynamic client.

## Tests

```sh
npm install
npm run typecheck
npm test
```

The tests sign tokens with a local JWKS server and script Auth0 and the API
through a fake `fetch`. They cover both challenge modes, the RFC 9728 metadata
and strict paths, the OBO request, caching and expiry, exchange failures, and
API 401/403 mapping.

## Deployment

`.github/workflows/deploy.yml` runs on every push to `main`: tests, then
`docker build --target prod` and push to
`us-central1-docker.pkg.dev/lettuce-mcp/services/mcp:<sha>`, then
`terraform apply` in `infra/` with the image digest. Terraform manages:

- Cloud Run service `mcp` (ingress from the load balancer only, `allUsers`
  invoker, runtime SA `run-mcp`, 0 to 2 instances, `AUTH_CHALLENGE_MODE=chatgpt`, `MTLS_MODE=enforce`);
- Auth0 resource servers `https://mcp.comolechuga.cl/mcp` and
  `http://localhost:8080/mcp`, scopes `orders:read` and `orders:write`, and the
  default third-party client grant used by ChatGPT;
- OBO Custom API clients `comolechuga-mcp-obo` and `comolechuga-mcp-obo-local`,
  their `client_secret_post` credentials, and their user grants to the API;
- Secret Manager secret `mcp-obo-client-secret`, mounted as `OBO_CLIENT_SECRET`.

Never apply locally. A local plan:

```sh
cd infra
terraform plan -var auth0_cli_login=true \
  -var image=$(gcloud run services describe mcp --project lettuce-mcp --region us-central1 \
    --format='value(spec.template.spec.containers[0].image)')
```

Registering the app in ChatGPT is done by hand: auth method "OAuth + No auth",
URL `https://mcp.comolechuga.cl/mcp`.
