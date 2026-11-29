"""Transport-level client authentication: only ChatGPT may use this server.

ChatGPT presents an OpenAI-managed client certificate
(https://developers.openai.com/plugins/build/auth, "Mutual TLS"). The MCP edge
load balancer (platform repository, mcp_edge.tf) validates the chain against
OpenAI's CAs in ALLOW_INVALID_OR_MISSING_CLIENT_CERT mode and forwards its
verdict in X-Client-Cert-* headers. The load balancer overwrites client-sent
headers with those names, and Cloud Run only accepts traffic from the load
balancer, so the headers can be trusted.

The load balancer cannot check the leaf SAN, so this middleware does: a request
is from ChatGPT when the chain is verified AND a SAN dnsName is
mtls.prod.connectors.openai.com.

MTLS_MODE:
- "off": no check (local development).
- "observe": log the verdict, never block (rollout).
- "enforce": reject anything else with 403, except PUBLIC_PATHS.
"""

import base64
import json
from typing import Literal

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

CHATGPT_CLIENT_CERT_SAN = "mtls.prod.connectors.openai.com"

# OpenAI's domain verification fetches its challenge without a certificate,
# and the protected resource metadata is public by definition.
PUBLIC_PATHS = {
    "/.well-known/openai-apps-challenge",
    "/.well-known/oauth-protected-resource/mcp",
}


def client_cert_verdict(path: str, headers: Headers) -> tuple[bool, str]:
    """(allowed, reason) from the load balancer headers."""
    if path in PUBLIC_PATHS:
        return True, "public_path"
    if headers.get("x-client-cert-present") != "true":
        return False, "no_certificate"
    if headers.get("x-client-cert-chain-verified") != "true":
        return False, "chain_not_verified"
    sans = [
        base64.b64decode(value.strip()).decode("utf-8", "replace")
        for value in headers.get("x-client-cert-dnsname-sans", "").split(",")
        if value.strip()
    ]
    if CHATGPT_CLIENT_CERT_SAN not in sans:
        return False, "unexpected_san"
    return True, "chatgpt"


class ChatGptClientCertMiddleware:
    def __init__(self, app: ASGIApp, mode: Literal["off", "observe", "enforce"]) -> None:
        self.app = app
        self.mode = mode

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or self.mode == "off":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        allowed, reason = client_cert_verdict(scope["path"], headers)
        if reason != "public_path":
            entry = {
                "message": "client certificate check",
                "mtls_mode": self.mode,
                "path": scope["path"],
                "allowed": allowed,
                "reason": reason,
                "cert_error": headers.get("x-client-cert-error") or None,
            }
            print(json.dumps(entry), flush=True)
        if allowed or self.mode == "observe":
            await self.app(scope, receive, send)
            return
        response = JSONResponse(
            {"detail": "This MCP server only accepts connections from ChatGPT."}, status_code=403
        )
        await response(scope, receive, send)
