"""The ASGI app: `uvicorn app.main:app`."""

import httpx
from fastmcp.server.auth.providers.jwt import JWTVerifier
from starlette.middleware import Middleware

from .client_cert import ChatGptClientCertMiddleware
from .config import MCP_PATH, get_settings
from .server import create_server

settings = get_settings()

verifier = JWTVerifier(
    jwks_uri=f"{settings.auth0_issuer}.well-known/jwks.json",
    issuer=settings.auth0_issuer,
    audience=settings.resource_url,
    algorithm="RS256",
)
mcp = create_server(settings, verifier, httpx.AsyncClient())

# Stateless Streamable HTTP with JSON responses: no sessions to keep, which
# suits Cloud Run. The client certificate check runs before anything else.
app = mcp.http_app(
    path=MCP_PATH,
    stateless_http=True,
    json_response=True,
    middleware=[Middleware(ChatGptClientCertMiddleware, mode=settings.mtls_mode)],
)
