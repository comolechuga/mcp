import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHATGPT_CLIENT_CERT_SAN } from "../src/auth/client-cert.js";
import { parseMtlsMode } from "../src/auth/mtls-mode.js";
import { startIssuer, withApp, type Issuer } from "./support.js";

let issuer: Issuer;
before(async () => {
  issuer = await startIssuer();
});
after(() => issuer.close());

const b64 = (value: string) => Buffer.from(value).toString("base64");

/** Headers the MCP edge load balancer adds for a ChatGPT connection. */
const chatgpt = {
  "x-client-cert-present": "true",
  "x-client-cert-chain-verified": "true",
  "x-client-cert-dnsname-sans": `${b64("other.example")},${b64(CHATGPT_CLIENT_CERT_SAN)}`,
};

function listTools(url: string, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

test("MTLS_MODE defaults to off and rejects unknown values", () => {
  assert.equal(parseMtlsMode(undefined), "off");
  assert.equal(parseMtlsMode("enforce"), "enforce");
  assert.throws(() => parseMtlsMode("strict"));
});

test("enforce: the ChatGPT certificate verdict is accepted", async () => {
  await withApp(issuer.url, { mode: "chatgpt", config: { mtlsMode: "enforce" } }, async (url) => {
    assert.equal((await listTools(url, chatgpt)).status, 200);
  });
});

test("enforce: requests without the ChatGPT certificate get 403", async () => {
  const cases: Record<string, Record<string, string>> = {
    "no certificate": {},
    "certificate not present": { ...chatgpt, "x-client-cert-present": "false" },
    "chain not verified": { ...chatgpt, "x-client-cert-chain-verified": "false" },
    "another SAN": { ...chatgpt, "x-client-cert-dnsname-sans": b64("mtls.prod.connectors.example.com") },
    "SAN not base64-decoded match": { ...chatgpt, "x-client-cert-dnsname-sans": CHATGPT_CLIENT_CERT_SAN },
  };
  await withApp(issuer.url, { mode: "chatgpt", config: { mtlsMode: "enforce" } }, async (url) => {
    for (const [name, headers] of Object.entries(cases)) {
      const response = await listTools(url, headers);
      assert.equal(response.status, 403, name);
      assert.equal((await response.json()).error, "forbidden", name);
    }
  });
});

test("enforce: discovery metadata stays public", async () => {
  await withApp(issuer.url, { mode: "chatgpt", config: { mtlsMode: "enforce" } }, async (url) => {
    const metadata = await fetch(url.replace("/mcp", "/.well-known/oauth-protected-resource/mcp"));
    assert.equal(metadata.status, 200);
  });
});

test("observe: requests without a certificate still pass", async () => {
  await withApp(issuer.url, { mode: "chatgpt", config: { mtlsMode: "observe" } }, async (url) => {
    assert.equal((await listTools(url)).status, 200);
  });
});
