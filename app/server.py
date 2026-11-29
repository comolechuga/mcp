"""The comolechuga MCP server: four tools over the lettuce API.

Every request must carry an Auth0 access token for this server with both
scopes. FastMCP's RemoteAuthProvider enforces it at the HTTP level with the
MCP specification's challenges (401, or 403 insufficient_scope) and publishes
the protected resource metadata, so ChatGPT and the MCP Inspector sign in the
same way.
"""

import json
import logging
from typing import Annotated

import httpx
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import RemoteAuthProvider, TokenVerifier
from fastmcp.server.dependencies import get_access_token
from mcp.types import ToolAnnotations
from pydantic import Field

from .api import ApiClient, ApiError
from .config import Settings
from .models import Order, OrderStatus, Prices, Variety
from .obo import OboExchanger, TokenExchangeError

SCOPES = ["orders:read", "orders:write"]

UNAVAILABLE = "The lettuce service is unavailable right now. Try again in a moment."
SIGN_IN_AGAIN = "Your session is no longer valid. Sign in again to continue."

READ_ONLY = ToolAnnotations(
    readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False
)


def log(severity: str, message: str) -> None:
    print(json.dumps({"severity": severity, "message": message}), flush=True)


def create_server(settings: Settings, verifier: TokenVerifier, http: httpx.AsyncClient) -> FastMCP:
    auth = RemoteAuthProvider(
        token_verifier=verifier,
        authorization_servers=[settings.auth0_issuer],
        base_url=settings.public_url,
        scopes_supported=SCOPES,
        required_scopes=SCOPES,
    )
    # Unexpected exceptions reach clients as a generic error; ToolError
    # messages are shown as they are.
    mcp = FastMCP("comolechuga", auth=auth, mask_error_details=True)
    api = ApiClient(settings.api_base_url, http)
    obo = OboExchanger(
        token_url=f"{settings.auth0_issuer}oauth/token",
        client_id=settings.obo_client_id,
        client_secret=settings.obo_client_secret.get_secret_value(),
        audience=settings.api_audience,
        http=http,
    )

    async def api_token(scope: str) -> str:
        """Exchanges the caller's token for an API token with `scope`."""
        caller = get_access_token()
        try:
            return await obo.api_token(caller.claims["sub"], caller.token, scope)
        except TokenExchangeError as error:
            log("WARNING", str(error))
            message = SIGN_IN_AGAIN if error.kind == "rejected" else UNAVAILABLE
            raise ToolError(message, log_level=logging.WARNING) from None

    async def unknown_city(city: str) -> ToolError:
        try:
            cities = f" Supported cities: {', '.join(await api.cities())}."
        except ApiError, httpx.HTTPError:
            cities = ""
        # The user's mistake, not the server's: logged at INFO.
        return ToolError(f'"{city}" is not a supported city.{cities}', log_level=logging.INFO)

    async def api_failure(error: Exception, scope: str, city: str | None = None) -> ToolError:
        """Maps an API failure to the message the user sees."""
        # repr: some httpx errors (timeouts) have an empty message.
        log("WARNING", f"API call failed: {error!r}")
        if isinstance(error, ApiError):
            if error.status in (401, 403):
                obo.invalidate(get_access_token().claims["sub"], scope)
                return ToolError(SIGN_IN_AGAIN, log_level=logging.WARNING)
            if error.status == 404 and city is not None:
                # 404 from /v1/prices and POST /v1/orders means an unknown city.
                return await unknown_city(city)
            if error.status == 422:
                message = f"The order was not accepted: {error.detail}"
                return ToolError(message, log_level=logging.INFO)
        return ToolError(UNAVAILABLE, log_level=logging.WARNING)

    @mcp.tool(annotations=READ_ONLY)
    async def get_lettuce_prices(
        city: Annotated[
            str,
            Field(min_length=2, description="Chilean city, for example Santiago or Valparaíso."),
        ],
    ) -> Prices:
        """Get current lettuce prices (mock data) in a Chilean city, per variety, in CLP."""
        # Prices are public, but the API records who searched when it gets a
        # token. The read token is shared with list_lettuce_orders.
        token = await api_token("orders:read")
        try:
            return await api.prices(token, city)
        except (ApiError, httpx.HTTPError) as error:
            raise await api_failure(error, "orders:read", city) from None

    @mcp.tool(
        annotations=ToolAnnotations(
            readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=False
        )
    )
    async def create_lettuce_order(
        city: Annotated[str, Field(min_length=2, description="Chilean city of the delivery.")],
        variety: Annotated[Variety, Field(description="Lettuce variety.")],
        quantity: Annotated[int, Field(ge=1, le=50, description="Number of lettuces, 1 to 50.")],
        address: Annotated[
            str, Field(min_length=5, max_length=200, description="Delivery street address.")
        ],
    ) -> Order:
        """Create a delivery order of lettuces for the signed-in user (mock order, nothing is
        shipped)."""
        token = await api_token("orders:write")
        order = {"city": city, "variety": variety, "quantity": quantity, "address": address}
        try:
            return await api.create_order(token, order)
        except (ApiError, httpx.HTTPError) as error:
            raise await api_failure(error, "orders:write", city) from None

    @mcp.tool(annotations=READ_ONLY)
    async def list_lettuce_orders(
        status: Annotated[
            OrderStatus | None, Field(description="Only return orders in this status.")
        ] = None,
    ) -> list[Order]:
        """List the signed-in user's lettuce delivery orders and their status, newest first."""
        token = await api_token("orders:read")
        try:
            return await api.list_orders(token, status)
        except (ApiError, httpx.HTTPError) as error:
            raise await api_failure(error, "orders:read") from None

    @mcp.tool(annotations=READ_ONLY)
    def whoami() -> dict[str, str]:
        """Return a stable identifier for the signed-in account."""
        return {"id": get_access_token().claims["sub"]}

    return mcp
