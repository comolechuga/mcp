# comolechuga MCP

MCP server of the comolechuga proof of concept, served at
`https://mcp.comolechuga.cl/mcp` for ChatGPT. It holds no data: every tool
calls the [comolechuga API](https://github.com/comolechuga/api) as the
signed-in user. The contract is section 9 of
[`platform/docs/contracts.md`](https://github.com/comolechuga/platform/blob/main/docs/contracts.md).

## Tools

Every tool requires sign-in. The server enforces it for the whole endpoint.

| Tool | API call | OBO scope |
|---|---|---|
| `get_lettuce_prices(city)` | `GET /v1/prices` (public; the token lets the API record who searched) | `orders:read` |
| `list_lettuce_orders(status?)` | `GET /v1/orders` | `orders:read` |
| `create_lettuce_order(city, variety, quantity, address)` | `POST /v1/orders` | `orders:write` |
| `whoami()` | none: the `sub` of the caller's token | — |

Tools return the API's objects as they are (snake_case), as structured
content.

## How it works

A [FastMCP](https://gofastmcp.com) server that sticks to FastMCP's documented
patterns:

```
app/
  main.py         # the ASGI app: JWT verifier, http_app, client certificate middleware
  server.py       # create_server(): RemoteAuthProvider and the four tools
  config.py       # settings from environment variables (pydantic-settings)
  models.py       # the API's types (Pydantic)
  api.py          # API client (httpx)
  obo.py          # Auth0 On-Behalf-Of token exchange, cached per (sub, scope)
  client_cert.py  # only ChatGPT may connect (mutual TLS verdict from the load balancer)
```

- **Sign-in.** `RemoteAuthProvider` with a `JWTVerifier` for Auth0 (RS256,
  issuer, audience `https://mcp.comolechuga.cl/mcp`). Every request needs a
  token with `orders:read` and `orders:write`. Otherwise FastMCP answers as
  the MCP specification says: `401` with `WWW-Authenticate:
  Bearer resource_metadata=...`, or `403 insufficient_scope`. It also serves
  the RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp`.
  ChatGPT and the MCP Inspector sign in the same way, so there is no
  client-specific code. Details: [docs/authentication.md](docs/authentication.md).
- **Calling the API.** The caller's token is never forwarded. Each tool
  exchanges it through Auth0 On-Behalf-Of for an API token with only the
  scope the tool needs, and the API sees the chain (`act`) ending at ChatGPT.
- **Errors.** API failures become tool errors (`ToolError`): an unknown city
  lists the supported cities, a rejected order shows the API's validation
  detail, a refused token asks to sign in again, and anything else says the
  service is unavailable. Unexpected exceptions are masked.
- **Transport.** Stateless Streamable HTTP with JSON responses
  (`stateless_http=True`, `json_response=True`), which suits Cloud Run.
- **Only ChatGPT.** In production `MTLS_MODE=enforce`. The MCP edge load
  balancer validates ChatGPT's OpenAI-managed client certificate, and the
  middleware also requires the SAN `mtls.prod.connectors.openai.com`. See
  `app/client_cert.py`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:8080` | Origin of this server; the OAuth resource is `$PUBLIC_URL/mcp` |
| `AUTH0_ISSUER` | `https://comolechuga-dev.us.auth0.com/` | Token issuer |
| `MTLS_MODE` | `off` | `off`, `observe` or `enforce` |
| `API_BASE_URL`, `API_AUDIENCE` | `https://api.comolechuga.cl` | The API and the audience of exchanged tokens |
| `OBO_CLIENT_ID`, `OBO_CLIENT_SECRET` | empty | On-Behalf-Of client. Without it, tools answer "unavailable" |

## Local development

Requires [uv](https://docs.astral.sh/uv/). The server runs alone on
`http://localhost:8080/mcp` and calls the production API. Auth0 has a separate
resource server (`http://localhost:8080/mcp`) and OBO client for it, so local
tokens and secrets never work against production.

1. Create `.env` with the local OBO client. The secret is a sensitive
   Terraform output (reading it needs access to the state bucket):

   ```sh
   cp .env.example .env
   cd infra && terraform init
   terraform output -raw obo_local_client_id       # OBO_CLIENT_ID
   terraform output -raw obo_local_client_secret   # OBO_CLIENT_SECRET
   ```

2. Start the server:

   ```sh
   uv sync
   uv run uvicorn app.main:app --port 8080 --reload   # or: docker compose up --build
   ```

3. Call it with the MCP Inspector CLI. The first call runs OAuth (dynamic
   registration, browser login), exactly as ChatGPT does:

   ```sh
   MCP_AUTO_OPEN_ENABLED=true npx @modelcontextprotocol/inspector --cli \
     http://localhost:8080/mcp --transport http \
     --method tools/call --tool-name get_lettuce_prices --tool-arg city=Santiago
   ```

   `MCP_AUTO_OPEN_ENABLED=true` opens the browser when stdin is not a TTY. Add
   `--relogin` to discard the stored token. Each Inspector registration creates
   an Auth0 dynamic client.

## Tests

```sh
uv run pytest
```

The tests run the real ASGI app with Starlette's `TestClient`, sign tokens with
a test key, and fake Auth0 and the API with `httpx.MockTransport`. They cover
the 401/403 challenges and metadata, every tool, the OBO request, caching and
failures, error mapping, and the client certificate check.

## Deployment

`.github/workflows/deploy.yml` runs on every push to `main`:
1. lint and tests;
2. build and push `us-central1-docker.pkg.dev/lettuce-mcp/services/mcp:<sha>`;
3. `terraform apply` in `infra/` with the image digest.

Terraform manages:

- Cloud Run service `mcp` (ingress from the load balancer only, `allUsers`
  invoker, runtime SA `run-mcp`, 1 to 2 instances (one always warm, CPU only during requests), `MTLS_MODE=enforce`);
- Auth0 resource servers `https://mcp.comolechuga.cl/mcp` and
  `http://localhost:8080/mcp`, scopes `orders:read` and `orders:write`, and the
  default third-party client grant used by ChatGPT and the Inspector;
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

Registering the app in ChatGPT is done by hand: auth method **"OAuth"**, URL
`https://mcp.comolechuga.cl/mcp`.
