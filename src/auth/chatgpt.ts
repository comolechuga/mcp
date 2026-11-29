/**
 * "chatgpt" challenge mode (OpenAI Apps SDK). See ./mode.ts for how it differs
 * from "mcp-spec".
 *
 * The protected tool runs, finds the token missing or short of scopes, and
 * returns a tool error. The HTTP response is 200, and the RFC 6750 challenge
 * goes in `_meta["mcp/www_authenticate"]` of the tool result. ChatGPT shows its
 * account linking UI only when this challenge appears on a tool that declares
 * `oauth2` in `securitySchemes`.
 * https://developers.openai.com/apps-sdk/build/auth
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import type { AccessDecision } from "./access.js";
import { protectedResourceMetadataUrl } from "./token.js";
import { bearerChallenge } from "./www-authenticate.js";

export function chatgptToolChallenge(
  config: Config,
  denied: Extract<AccessDecision, { allowed: false }>,
): CallToolResult {
  const message =
    denied.reason === "missing_token"
      ? "Sign in to manage your lettuce orders."
      : `This action needs the ${denied.requiredScopes.join(" ")} permission.`;
  const challenge = bearerChallenge({
    resourceMetadata: protectedResourceMetadataUrl(config),
    // OpenAI requires `error` and `error_description` even when there is no
    // token. Its example uses `insufficient_scope` for that case too.
    error: "insufficient_scope",
    errorDescription: message,
    scopes: denied.requiredScopes,
  });
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    _meta: { "mcp/www_authenticate": [challenge] },
  };
}
