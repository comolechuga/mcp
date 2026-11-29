import asyncio

import httpx

from app.obo import OboExchanger

from .conftest import TOKEN_URL, api_token


def exchanger(handler, clock=lambda: 1_000.0) -> OboExchanger:
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return OboExchanger(TOKEN_URL, "obo-client", "obo-secret", "https://api", http, clock=clock)


def test_tokens_are_cached_until_shortly_before_they_expire():
    calls = []
    token = api_token(expires_in=900)

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={"access_token": token})

    import time

    now = [time.time()]
    obo = exchanger(handler, clock=lambda: now[0])

    async def run():
        assert await obo.api_token("alice", "subject", "orders:read") == token
        await obo.api_token("alice", "subject", "orders:read")
        await obo.api_token("bob", "subject", "orders:read")
        now[0] += 900 - 30  # within the 60 s refresh margin
        await obo.api_token("alice", "subject", "orders:read")

    asyncio.run(run())
    assert len(calls) == 3


def test_concurrent_calls_share_one_exchange():
    calls = []

    async def handler(request):
        calls.append(request)
        await asyncio.sleep(0.01)
        return httpx.Response(200, json={"access_token": api_token()})

    obo = exchanger(handler)

    async def run():
        await asyncio.gather(*(obo.api_token("alice", "s", "orders:read") for _ in range(5)))

    asyncio.run(run())
    assert len(calls) == 1


def test_error_messages_never_include_the_response_body():
    obo = exchanger(
        lambda request: httpx.Response(
            400, json={"error": "invalid_grant", "error_description": "obo-secret echoed"}
        )
    )
    try:
        asyncio.run(obo.api_token("alice", "subject", "orders:read"))
    except Exception as error:
        assert "obo-secret" not in str(error)
        assert "invalid_grant" in str(error)
    else:
        raise AssertionError("expected a TokenExchangeError")
