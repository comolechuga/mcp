/**
 * "mcp-spec" challenge mode (MCP 2026-07-28 authorization spec). See ./mode.ts
 * for how it differs from "chatgpt".
 *
 * The check runs before the MCP transport. A `tools/call` to a protected tool
 * is rejected at the HTTP level, so it never reaches the tool handler:
 * - no token: HTTP 401, `WWW-Authenticate` with `scope` and no `error`;
 * - token without a needed scope: HTTP 403, `error="insufficient_scope"`.
 * Every other request, including public tools, continues to the transport.
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
 */
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { NextFunction, Request, Response } from "express";
import type { Config } from "../config.js";
import { checkAccess, isToolName, type AccessDecision, type Scope } from "./access.js";
import { protectedResourceMetadataUrl } from "./token.js";
import { bearerChallenge } from "./www-authenticate.js";

type Denied = Extract<AccessDecision, { allowed: false }>;

export function mcpSpecChallenge(config: Config) {
  return (req: Request & { auth?: AuthInfo }, res: Response, next: NextFunction) => {
    const denied = calledTools(req.body)
      .map((tool) => checkAccess(tool, req.auth))
      .filter((decision): decision is Denied => !decision.allowed);
    if (denied.length === 0) return next();

    // Spec: emit every scope the operation needs in one challenge, instead of
    // one missing scope per retry.
    const scopes = [...new Set<Scope>(denied.flatMap((d) => d.requiredScopes))];
    const resourceMetadata = protectedResourceMetadataUrl(config);

    if (denied.some((d) => d.reason === "missing_token")) {
      res
        .status(401)
        .set("WWW-Authenticate", bearerChallenge({ resourceMetadata, scopes }))
        .json({ error: "unauthorized", error_description: "Sign in to use this tool." });
      return;
    }

    const description = `This action needs the ${scopes.join(" ")} permission.`;
    res
      .status(403)
      .set(
        "WWW-Authenticate",
        bearerChallenge({ resourceMetadata, error: "insufficient_scope", errorDescription: description, scopes }),
      )
      .json({ error: "insufficient_scope", error_description: description });
  };
}

/** Known tools named by `tools/call` messages in a JSON-RPC message or batch. */
function calledTools(body: unknown) {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages.flatMap((message) => {
    if (typeof message !== "object" || message === null) return [];
    const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
    const name = params?.name;
    return method === "tools/call" && isToolName(name) ? [name] : [];
  });
}
