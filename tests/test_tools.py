import httpx

from .conftest import API, ORDER, PRICES, TOKEN_URL, call_tool, make_token, rpc


def test_prices_exchange_the_token_and_reach_the_api_with_it(client, downstream):
    result = call_tool(client, "get_lettuce_prices", city="santiago")
    assert result["isError"] is False
    assert result["structuredContent"] == PRICES

    [exchange] = downstream.exchanges()
    assert exchange["grant_type"] == "urn:ietf:params:oauth:grant-type:token-exchange"
    assert exchange["audience"] == API
    assert exchange["scope"] == "orders:read"
    assert exchange["client_id"] == "obo-client"
    [api_call] = downstream.api_calls()
    assert api_call.url.params["city"] == "santiago"
    # The API gets the exchanged token, never the caller's.
    assert api_call.headers["authorization"] != f"Bearer {exchange['subject_token']}"
    assert api_call.headers["authorization"].startswith("Bearer ")


def test_create_order_uses_the_write_scope(client, downstream):
    result = call_tool(
        client,
        "create_lettuce_order",
        city="Santiago",
        variety="costina",
        quantity=2,
        address="Av. Siempre Viva 742",
    )
    assert result["structuredContent"] == ORDER
    assert downstream.exchanges()[0]["scope"] == "orders:write"
    [api_call] = downstream.api_calls()
    assert api_call.method == "POST"
    assert api_call.read() == (
        b'{"city":"Santiago","variety":"costina","quantity":2,"address":"Av. Siempre Viva 742"}'
    )


def test_list_orders_filters_by_status_and_reuses_the_exchanged_token(client, downstream):
    result = call_tool(client, "list_lettuce_orders", status="pending")
    assert result["structuredContent"] == {"result": [ORDER]}
    call_tool(client, "list_lettuce_orders")
    call_tool(client, "get_lettuce_prices", city="Santiago")
    assert len(downstream.exchanges()) == 1, "one exchange per user and scope"
    assert downstream.api_calls()[0].url.params["status"] == "pending"


def test_invalid_arguments_are_rejected_before_any_call(client, downstream):
    arguments = {"city": "Santiago", "variety": "iceberg", "quantity": 99, "address": "x"}
    response = rpc(
        client, "tools/call", {"name": "create_lettuce_order", "arguments": arguments}, make_token()
    )
    assert response.json()["result"]["isError"] is True
    assert downstream.requests == []


def test_unknown_city_lists_the_supported_cities(downstream):
    from .conftest import build_client

    def unknown(request: httpx.Request):
        url = str(request.url)
        if url.startswith(f"{API}/v1/prices") or url == f"{API}/v1/orders":
            return httpx.Response(404, json={"detail": 'Unknown city "Gotham".'})
        return None

    downstream.override = unknown
    expected = '"Gotham" is not a supported city. Supported cities: Santiago, Valparaíso.'
    with build_client(downstream) as client:
        prices = call_tool(client, "get_lettuce_prices", city="Gotham")
        assert prices["isError"] is True
        assert prices["content"][0]["text"] == expected
        order = call_tool(
            client,
            "create_lettuce_order",
            city="Gotham",
            variety="costina",
            quantity=1,
            address="Somewhere 123",
        )
        assert order["content"][0]["text"] == expected


def test_rejected_order_shows_the_validation_detail(downstream):
    from .conftest import build_client

    def invalid(request: httpx.Request):
        if request.method == "POST" and str(request.url).startswith(API):
            detail = [
                {"loc": ["body", "address"], "msg": "String should have at least 5 characters"}
            ]
            return httpx.Response(422, json={"detail": detail})
        return None

    downstream.override = invalid
    with build_client(downstream) as client:
        result = call_tool(
            client,
            "create_lettuce_order",
            city="Santiago",
            variety="costina",
            quantity=1,
            address="Somewhere 123",
        )
    assert result["content"][0]["text"] == (
        "The order was not accepted: address: String should have at least 5 characters"
    )


def test_api_refusal_asks_to_sign_in_again_and_drops_the_cached_token(downstream):
    from .conftest import build_client

    refusals = iter([httpx.Response(403, json={"detail": "Not enough permissions"})])

    def refuse_once(request: httpx.Request):
        if str(request.url).startswith(f"{API}/v1/orders"):
            return next(refusals, None)
        return None

    downstream.override = refuse_once
    with build_client(downstream) as client:
        result = call_tool(client, "list_lettuce_orders")
        assert result["isError"] is True
        assert "Sign in again" in result["content"][0]["text"]
        assert call_tool(client, "list_lettuce_orders")["isError"] is False
    assert len(downstream.exchanges()) == 2


def test_exchange_failures(downstream):
    from .conftest import build_client

    cases = {
        400: ({"error": "invalid_grant"}, "Sign in again"),
        403: ({"error": "access_denied"}, "Sign in again"),
        401: ({"error": "access_denied"}, "unavailable"),  # wrong OBO client secret
        503: ({}, "unavailable"),
    }
    for status, (body, message) in cases.items():
        downstream.override = lambda request, s=status, b=body: (
            httpx.Response(s, json=b) if str(request.url) == TOKEN_URL else None
        )
        with build_client(downstream) as client:
            result = call_tool(client, "list_lettuce_orders")
        assert result["isError"] is True, status
        assert message in result["content"][0]["text"], status


def test_missing_obo_configuration_is_unavailable(downstream):
    from .conftest import build_client

    with build_client(downstream, obo_client_secret="") as client:
        result = call_tool(client, "list_lettuce_orders")
    assert "unavailable" in result["content"][0]["text"]
    assert downstream.requests == []


def test_api_timeout_is_unavailable_and_logged(downstream, capsys):
    from .conftest import build_client

    def slow(request: httpx.Request):
        if str(request.url).startswith(f"{API}/v1/orders"):
            raise httpx.ReadTimeout("", request=request)
        return None

    downstream.override = slow
    with build_client(downstream) as client:
        result = call_tool(client, "list_lettuce_orders")
    assert "unavailable" in result["content"][0]["text"]
    assert "ReadTimeout" in capsys.readouterr().out
