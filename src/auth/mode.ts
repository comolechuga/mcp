/**
 * How the server tells a client to sign in or grant more scopes.
 *
 * The two modes are mutually exclusive. A challenge is either an HTTP error
 * response or a successful JSON-RPC response carrying a tool error, never both.
 *
 * |                           | "chatgpt" (production)               | "mcp-spec" (MCP Inspector, other clients)  |
 * |---------------------------|--------------------------------------|--------------------------------------------|
 * | Defined by                | OpenAI Apps SDK                      | MCP 2026-07-28 authorization spec          |
 * | Implemented in            | ./chatgpt.ts                         | ./mcp-spec.ts                              |
 * | Where the check runs      | Tool handler, after MCP dispatch     | Express middleware, before MCP dispatch    |
 * | Tool needs sign-in        | HTTP 200, tool result `isError: true` | HTTP 401                                  |
 * | Token lacks a scope       | HTTP 200, tool result `isError: true` | HTTP 403                                  |
 * | Where the challenge goes  | `_meta["mcp/www_authenticate"]`      | `WWW-Authenticate` response header         |
 * | `error` when no token     | `insufficient_scope` (OpenAI requires `error`) | omitted (RFC 6750 section 3.1)   |
 *
 * Shared by both modes:
 * - invalid or expired tokens get HTTP 401 `invalid_token` (./token.ts);
 * - public tools and non-tool requests are served without a token;
 * - `securitySchemes` are listed on every tool (./access.ts);
 * - the challenge `scope` holds the scopes the tool needs, and the client is
 *   expected to merge them with the scopes it already has.
 *
 * ChatGPT documents only the tool result challenge for per-tool linking, so
 * production uses "chatgpt". "mcp-spec" lets spec-compliant clients such as
 * the MCP Inspector run the OAuth flow when a protected tool is called.
 */
export const AUTH_CHALLENGE_MODES = ["chatgpt", "mcp-spec"] as const;
export type AuthChallengeMode = (typeof AUTH_CHALLENGE_MODES)[number];

export function parseAuthChallengeMode(value: string | undefined): AuthChallengeMode {
  const mode = value || "chatgpt";
  if (!(AUTH_CHALLENGE_MODES as readonly string[]).includes(mode)) {
    throw new Error(`AUTH_CHALLENGE_MODE must be one of ${AUTH_CHALLENGE_MODES.join(", ")}, got "${mode}"`);
  }
  return mode as AuthChallengeMode;
}
