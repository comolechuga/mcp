from .conftest import CHATGPT, PUBLIC_URL, RESOURCE, make_token, rpc


def test_protected_resource_metadata(client):
    response = client.get("/.well-known/oauth-protected-resource/mcp")
    assert response.status_code == 200
    metadata = response.json()
    assert metadata["resource"] == RESOURCE
    assert metadata["authorization_servers"] == ["https://comolechuga-dev.us.auth0.com/"]
    assert metadata["scopes_supported"] == ["orders:read", "orders:write"]


def test_no_token_is_401_pointing_to_the_metadata(client):
    response = rpc(client, "tools/list")
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == (
        f'Bearer resource_metadata="{PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"'
    )


def test_invalid_tokens_are_401(client):
    for token in [
        "garbage",
        make_token(audience="https://api.example.test"),
        make_token(expires_in=-60),
    ]:
        response = rpc(client, "tools/list", token=token)
        assert response.status_code == 401
        assert 'error="invalid_token"' in response.headers["www-authenticate"]


def test_missing_scope_is_403_insufficient_scope(client):
    response = rpc(client, "tools/list", token=make_token(scope="orders:read"))
    assert response.status_code == 403
    assert 'error="insufficient_scope"' in response.headers["www-authenticate"]


def test_tools_list_has_the_four_tools_without_client_specific_metadata(client):
    response = rpc(client, "tools/list", token=make_token())
    assert response.status_code == 200
    tools = {tool["name"]: tool for tool in response.json()["result"]["tools"]}
    assert sorted(tools) == [
        "create_lettuce_order",
        "get_lettuce_prices",
        "list_lettuce_orders",
        "whoami",
    ]
    for tool in tools.values():
        assert "securitySchemes" not in tool.get("_meta", {})
    assert tools["list_lettuce_orders"]["annotations"]["readOnlyHint"] is True
    assert tools["create_lettuce_order"]["annotations"]["readOnlyHint"] is False


def test_whoami_returns_the_token_subject(client):
    response = rpc(client, "tools/call", {"name": "whoami", "arguments": {}}, make_token())
    assert response.json()["result"]["structuredContent"] == {"id": "auth0|alice"}
    assert CHATGPT  # the caller in make_token


def test_only_the_mcp_path_is_served(client):
    assert client.get("/").status_code == 404
    assert rpc(client, "tools/list", token=make_token()).status_code == 200
