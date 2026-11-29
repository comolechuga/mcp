"""Auth0 On-Behalf-Of token exchange (RFC 8693, contract section 9).

The MCP never forwards the caller's token to the API. It exchanges the token
(audience: this MCP) for an API token (audience: the API) for the same user.
Auth0 adds an `act` claim naming this server's OBO client and the original
client, for example ChatGPT.

Exchanged tokens are cached in memory per (sub, scope) until 60 s before they
expire. The cache is per instance, and instances are replaced on every deploy, so it is
short-lived anyway.
"""

import asyncio
import base64
import json
import time
from typing import Literal

import httpx

TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange"
ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token"
REFRESH_MARGIN_SECONDS = 60

# OAuth errors caused by this server's configuration, not by the user's token.
SERVER_SIDE_ERRORS = {
    "invalid_client",
    "unauthorized_client",
    "server_error",
    "temporarily_unavailable",
}


class TokenExchangeError(Exception):
    """Why an exchange failed.

    - `rejected`: Auth0 refused the caller's token or the user's grant (a 4xx
      other than 401). Signing in again can fix it.
    - `unavailable`: this server's configuration (Auth0 answers a wrong client
      secret with 401) or an outage. Signing in again does not help.
    """

    def __init__(self, kind: Literal["rejected", "unavailable"], message: str) -> None:
        super().__init__(message)
        self.kind = kind


def expiry_of(token: str) -> float | None:
    """`exp` of a JWT, without verifying it (the API verifies it)."""
    try:
        payload = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        return float(claims["exp"])
    except IndexError, KeyError, TypeError, ValueError:
        return None


class OboExchanger:
    def __init__(
        self,
        token_url: str,
        client_id: str,
        client_secret: str,
        audience: str,
        http: httpx.AsyncClient,
        clock=time.time,
    ) -> None:
        self.token_url = token_url
        self.client_id = client_id
        self.client_secret = client_secret
        self.audience = audience
        self.http = http
        self.clock = clock
        self.cache: dict[tuple[str, str], tuple[str, float]] = {}
        self.in_flight: dict[tuple[str, str], asyncio.Task[str]] = {}

    async def api_token(self, sub: str, subject_token: str, scope: str) -> str:
        """An API token for this user and scope, from the cache when possible."""
        key = (sub, scope)
        cached = self.cache.get(key)
        if cached and self.clock() < cached[1]:
            return cached[0]
        # Concurrent calls for the same user and scope share one exchange.
        if key not in self.in_flight:
            task = asyncio.ensure_future(self.exchange(key, subject_token))
            task.add_done_callback(lambda _: self.in_flight.pop(key, None))
            self.in_flight[key] = task
        return await self.in_flight[key]

    def invalidate(self, sub: str, scope: str) -> None:
        """Drops a cached token, for example after the API rejected it."""
        self.cache.pop((sub, scope), None)

    async def exchange(self, key: tuple[str, str], subject_token: str) -> str:
        if not (self.client_id and self.client_secret):
            raise TokenExchangeError(
                "unavailable", "OBO_CLIENT_ID and OBO_CLIENT_SECRET are not set"
            )
        try:
            response = await self.http.post(
                self.token_url,
                json={
                    "grant_type": TOKEN_EXCHANGE_GRANT,
                    "subject_token_type": ACCESS_TOKEN_TYPE,
                    "subject_token": subject_token,
                    "requested_token_type": ACCESS_TOKEN_TYPE,
                    "audience": self.audience,
                    "scope": key[1],
                    "client_id": self.client_id,
                    "client_secret": self.client_secret,
                },
                timeout=10,
            )
        except httpx.HTTPError as error:
            raise TokenExchangeError("unavailable", f"Token exchange failed: {error!r}") from None

        try:
            body = response.json()
        except ValueError:
            body = {}
        if response.is_error:
            code = body.get("error") if isinstance(body, dict) else None
            server_side = (
                response.status_code >= 500
                or response.status_code == 401
                or code in SERVER_SIDE_ERRORS
            )
            # Never log the body verbatim: keep it to the error code.
            raise TokenExchangeError(
                "unavailable" if server_side else "rejected",
                f"Token exchange returned {response.status_code} {code or '(no error code)'}",
            )

        token = body.get("access_token") if isinstance(body, dict) else None
        if not isinstance(token, str):
            raise TokenExchangeError("unavailable", "Token exchange response has no access_token")
        expires_at = expiry_of(token)
        if expires_at is None and isinstance(body.get("expires_in"), int | float):
            expires_at = self.clock() + body["expires_in"]
        if expires_at is not None:
            self.prune()
            self.cache[key] = (token, expires_at - REFRESH_MARGIN_SECONDS)
        return token

    def prune(self) -> None:
        now = self.clock()
        for key in [key for key, (_, refresh_at) in self.cache.items() if now >= refresh_at]:
            del self.cache[key]
