"""Client for the lettuce API. The MCP holds no data: every tool calls it, with
an API token obtained through On-Behalf-Of token exchange (obo.py)."""

from typing import Any

import httpx
from pydantic import TypeAdapter

from .models import Order, OrderStatus, Prices

API_TIMEOUT_SECONDS = 30


class ApiError(Exception):
    """A non-2xx API response. `detail` is FastAPI's error text."""

    def __init__(self, status: int, detail: str | None, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.detail = detail


def detail_text(body: Any) -> str | None:
    """FastAPI's `detail`: a string, or for 422 a list of `{loc, msg}`."""
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, str):
        return detail
    if isinstance(detail, list):
        parts = []
        for error in detail:
            field = ".".join(str(part) for part in error.get("loc", []) if part != "body")
            parts.append(f"{field}: {error.get('msg')}")
        return "; ".join(parts)
    return None


class ApiClient:
    def __init__(self, base_url: str, http: httpx.AsyncClient) -> None:
        self.base_url = base_url.rstrip("/")
        self.http = http

    async def cities(self) -> list[str]:
        return TypeAdapter(list[str]).validate_python(await self.request("GET", "/v1/cities"))

    async def prices(self, token: str, city: str) -> Prices:
        body = await self.request("GET", "/v1/prices", token, params={"city": city})
        return Prices.model_validate(body)

    async def list_orders(self, token: str, status: OrderStatus | None) -> list[Order]:
        params = {"status": status} if status else None
        body = await self.request("GET", "/v1/orders", token, params=params)
        return TypeAdapter(list[Order]).validate_python(body)

    async def create_order(self, token: str, order: dict[str, Any]) -> Order:
        return Order.model_validate(await self.request("POST", "/v1/orders", token, json=order))

    async def request(self, method: str, path: str, token: str | None = None, **kwargs) -> Any:
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        # Generous: a new API instance (deploy or scale-out) takes several seconds to start.
        response = await self.http.request(
            method, f"{self.base_url}{path}", headers=headers, timeout=API_TIMEOUT_SECONDS, **kwargs
        )
        if response.is_error:
            try:
                detail = detail_text(response.json())
            except ValueError:
                detail = None
            message = f"{method} {path} returned {response.status_code}"
            raise ApiError(
                response.status_code, detail, f"{message}: {detail}" if detail else message
            )
        return response.json()
