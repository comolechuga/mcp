"""The API's types (contract section 8 in the platform repository). Tools
return them as they are, so ChatGPT sees the same fields as every other
client of the API."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel

Variety = Literal["escarola", "costina", "hidroponica", "morada"]
OrderStatus = Literal["pending", "shipped", "delivered"]


class Price(BaseModel):
    variety: Variety
    unit_price: int
    """Price per lettuce in CLP."""


class Prices(BaseModel):
    city: str
    currency: Literal["CLP"]
    prices: list[Price]


class CreatedBy(BaseModel):
    client_id: str
    """Client that called the API: this server's On-Behalf-Of client."""
    actor: str | None = None
    """Original client the user signed in with, for example ChatGPT."""


class Order(BaseModel):
    id: str
    city: str
    variety: Variety
    quantity: int
    address: str
    unit_price: int
    shipping_fee: int
    total: int
    currency: Literal["CLP"]
    status: OrderStatus
    created_at: datetime
    created_by: CreatedBy
