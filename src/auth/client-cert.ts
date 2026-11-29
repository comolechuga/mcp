/**
 * Transport-level client authentication: only ChatGPT may use this server.
 *
 * ChatGPT presents an OpenAI-managed client certificate
 * (https://developers.openai.com/plugins/build/auth, "Mutual TLS"). The MCP
 * edge load balancer (platform repository, mcp_edge.tf) validates the chain
 * against OpenAI's CAs in ALLOW_INVALID_OR_MISSING_CLIENT_CERT mode and
 * forwards its verdict in X-Client-Cert-* headers. The load balancer
 * overwrites client-sent headers with those names, and Cloud Run only accepts
 * traffic from the load balancer, so the headers can be trusted.
 *
 * The load balancer cannot check the leaf SAN, so this middleware does:
 * a request is from ChatGPT when the chain is verified AND a SAN dnsName is
 * mtls.prod.connectors.openai.com.
 *
 * MTLS_MODE:
 * - "off": no check (local development).
 * - "observe": log the verdict, never block (rollout).
 * - "enforce": reject anything else with 403, except PUBLIC_PATHS.
 */
import type { NextFunction, Request, Response } from "express";
import type { MtlsMode } from "./mtls-mode.js";
import { PROTECTED_RESOURCE_METADATA_PATH } from "./token.js";

export const CHATGPT_CLIENT_CERT_SAN = "mtls.prod.connectors.openai.com";

/**
 * Discovery paths that stay reachable without a client certificate. OpenAI's
 * domain verification fetches the challenge without one, and the protected
 * resource metadata is public by definition.
 */
export const PUBLIC_PATHS = new Set([
  "/.well-known/openai-apps-challenge",
  PROTECTED_RESOURCE_METADATA_PATH,
]);

export type ClientCertVerdict =
  | { allowed: true; reason: "chatgpt" | "public_path" }
  | { allowed: false; reason: "no_certificate" | "chain_not_verified" | "unexpected_san" };

/** Decides from the load balancer headers whether the caller is ChatGPT. */
export function clientCertVerdict(req: Pick<Request, "path" | "get">): ClientCertVerdict {
  if (PUBLIC_PATHS.has(req.path)) return { allowed: true, reason: "public_path" };
  if (req.get("x-client-cert-present") !== "true") return { allowed: false, reason: "no_certificate" };
  if (req.get("x-client-cert-chain-verified") !== "true") return { allowed: false, reason: "chain_not_verified" };
  const sans = (req.get("x-client-cert-dnsname-sans") ?? "")
    .split(",")
    .filter(Boolean)
    .map((value) => Buffer.from(value.trim(), "base64").toString("utf8"));
  if (!sans.includes(CHATGPT_CLIENT_CERT_SAN)) return { allowed: false, reason: "unexpected_san" };
  return { allowed: true, reason: "chatgpt" };
}

export function requireChatGptClientCert(mode: MtlsMode) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (mode === "off") return next();
    const verdict = clientCertVerdict(req);
    if (verdict.reason !== "public_path") {
      console.log(
        JSON.stringify({
          message: "client certificate check",
          mtls_mode: mode,
          path: req.path,
          allowed: verdict.allowed,
          reason: verdict.reason,
          cert_error: req.get("x-client-cert-error") || undefined,
        }),
      );
    }
    if (verdict.allowed || mode === "observe") return next();
    res.status(403).json({ error: "forbidden", message: "This MCP server only accepts connections from ChatGPT." });
  };
}
