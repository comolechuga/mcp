import json
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import Any

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastmcp.server.auth.providers.jwt import JWTVerifier
from starlette.middleware import Middleware
from starlette.testclient import TestClient

from app.client_cert import ChatGptClientCertMiddleware
from app.config import MCP_PATH, Settings
from app.server import create_server

ISSUER = "https://comolechuga-dev.us.auth0.com/"
PUBLIC_URL = "https://mcp.example.test"
RESOURCE = f"{PUBLIC_URL}/mcp"
API = "https://api.example.test"
TOKEN_URL = f"{ISSUER}oauth/token"
CHATGPT = "https://chatgpt.com/oauth/client.json"

signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
public_pem = (
    signing_key.public_key()
    .public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
    .decode()
)

ORDER = {
    "id": "o1",
    "city": "Santiago",
    "variety": "costina",
    "quantity": 2,
    "address": "Av. Siempre Viva 742",
    "unit_price": 1000,
    "shipping_fee": 2990,
    "total": 4990,
    "currency": "CLP",
    "status": "pending",
    "created_at": "2026-11-29T12:00:00Z",
    "created_by": {"client_id": "obo-client", "actor": CHATGPT},
}
PRICES = {
    "city": "Santiago",
    "currency": "CLP",
    "prices": [{"variety": "costina", "unit_price": 1000}],
}


def make_token(
    scope: str = "orders:read orders:write", audience: str = RESOURCE, expires_in: int = 300
) -> str:
    now = int(time.time())
    claims = {
        "iss": ISSUER,
        "aud": audience,
        "sub": "auth0|alice",
        "iat": now,
        "exp": now + expires_in,
        "scope": scope,
        "client_id": CHATGPT,
    }
    return jwt.encode(claims, signing_key, algorithm="RS256")


def api_token(expires_in: int = 900) -> str:
    """An OBO result: the MCP never verifies it, it only reads `exp`."""
    exp = int(time.time()) + expires_in
    return jwt.encode({"aud": API, "exp": exp, "sub": "auth0|alice"}, "k" * 32, algorithm="HS256")


Handler = Callable[[httpx.Request], httpx.Response | None]


@dataclass
class Downstream:
    """Fake Auth0 token endpoint and API. `override` answers first."""

    override: Handler | None = None
    requests: list[httpx.Request] = field(default_factory=list)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.override and (response := self.override(request)):
            return response
        url = str(request.url)
        if url == TOKEN_URL:
            return httpx.Response(200, json={"access_token": api_token(), "expires_in": 900})
        if url == f"{API}/v1/cities":
            return httpx.Response(200, json=["Santiago", "Valparaíso"])
        if url.startswith(f"{API}/v1/prices"):
            return httpx.Response(200, json=PRICES)
        if url == f"{API}/v1/orders" and request.method == "POST":
            return httpx.Response(201, json=ORDER)
        if url.startswith(f"{API}/v1/orders"):
            return httpx.Response(200, json=[ORDER])
        return httpx.Response(500, json={"detail": f"unexpected {url}"})

    def exchanges(self) -> list[dict[str, Any]]:
        return [json.loads(r.content) for r in self.requests if str(r.url) == TOKEN_URL]

    def api_calls(self) -> list[httpx.Request]:
        return [r for r in self.requests if str(r.url).startswith(API)]


def settings(**overrides: Any) -> Settings:
    values = {
        "public_url": PUBLIC_URL,
        "auth0_issuer": ISSUER,
        "api_base_url": API,
        "api_audience": API,
        "obo_client_id": "obo-client",
        "obo_client_secret": "obo-secret",
    }
    return Settings(**(values | overrides))


def build_client(downstream: Downstream, **overrides: Any) -> TestClient:
    config = settings(**overrides)
    verifier = JWTVerifier(public_key=public_pem, issuer=ISSUER, audience=RESOURCE)
    http = httpx.AsyncClient(transport=httpx.MockTransport(downstream))
    mcp = create_server(config, verifier, http)
    app = mcp.http_app(
        path=MCP_PATH,
        stateless_http=True,
        json_response=True,
        middleware=[Middleware(ChatGptClientCertMiddleware, mode=config.mtls_mode)],
    )
    return TestClient(app, base_url=PUBLIC_URL)


@pytest.fixture
def downstream() -> Downstream:
    return Downstream()


@pytest.fixture
def client(downstream: Downstream) -> Iterator[TestClient]:
    with build_client(downstream) as client:
        yield client


def rpc(
    client: TestClient,
    method: str,
    params: dict[str, Any] | None = None,
    token: str | None = None,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    all_headers = {"Accept": "application/json, text/event-stream", **(headers or {})}
    if token:
        all_headers["Authorization"] = f"Bearer {token}"
    body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
    return client.post("/mcp", json=body, headers=all_headers)


def call_tool(client: TestClient, name: str, **arguments: Any) -> dict[str, Any]:
    response = rpc(client, "tools/call", {"name": name, "arguments": arguments}, make_token())
    assert response.status_code == 200, response.text
    return response.json()["result"]
