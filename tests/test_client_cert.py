import base64

from .conftest import Downstream, build_client, make_token, rpc


def sans(*names: str) -> str:
    return ",".join(base64.b64encode(name.encode()).decode() for name in names)


CHATGPT_HEADERS = {
    "X-Client-Cert-Present": "true",
    "X-Client-Cert-Chain-Verified": "true",
    "X-Client-Cert-Dnsname-Sans": sans("mtls.prod.connectors.openai.com"),
}


def test_enforce_accepts_only_chatgpt_and_public_paths(capsys):
    with build_client(Downstream(), mtls_mode="enforce") as client:
        assert (
            rpc(client, "tools/list", token=make_token(), headers=CHATGPT_HEADERS).status_code
            == 200
        )

        denied = rpc(client, "tools/list", token=make_token())
        assert denied.status_code == 403
        assert denied.json() == {"detail": "This MCP server only accepts connections from ChatGPT."}

        other_san = {**CHATGPT_HEADERS, "X-Client-Cert-Dnsname-Sans": sans("evil.example")}
        assert rpc(client, "tools/list", token=make_token(), headers=other_san).status_code == 403
        unverified = {**CHATGPT_HEADERS, "X-Client-Cert-Chain-Verified": "false"}
        assert rpc(client, "tools/list", token=make_token(), headers=unverified).status_code == 403

        assert client.get("/.well-known/oauth-protected-resource/mcp").status_code == 200

    output = capsys.readouterr().out
    assert '"reason": "chatgpt"' in output
    assert '"reason": "no_certificate"' in output
    assert '"reason": "unexpected_san"' in output
    assert '"reason": "chain_not_verified"' in output


def test_observe_logs_but_lets_requests_through(capsys):
    with build_client(Downstream(), mtls_mode="observe") as client:
        assert rpc(client, "tools/list", token=make_token()).status_code == 200
    assert '"allowed": false' in capsys.readouterr().out


def test_off_checks_nothing(capsys):
    with build_client(Downstream(), mtls_mode="off") as client:
        assert rpc(client, "tools/list", token=make_token()).status_code == 200
    assert "client certificate check" not in capsys.readouterr().out
