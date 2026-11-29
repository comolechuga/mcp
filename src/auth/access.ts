/**
 * Which tools need sign-in and which scopes they need. This is the single
 * source of truth for both challenge modes. tools.ts derives each tool's
 * `securitySchemes` from it, and the handlers and the MCP spec middleware
 * enforce it.
 */
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

export const SCOPES = ["orders:read", "orders:write"] as const;
export type Scope = (typeof SCOPES)[number];

export type ToolAccess =
  | { auth: "none" }
  /** Needs a signed-in user whose token carries every listed scope. */
  | { auth: "oauth2"; scopes: readonly Scope[] };

export const TOOL_ACCESS = {
  get_lettuce_prices: { auth: "none" },
  create_lettuce_order: { auth: "oauth2", scopes: ["orders:write"] },
  list_lettuce_orders: { auth: "oauth2", scopes: ["orders:read"] },
  whoami: { auth: "oauth2", scopes: [] },
} as const satisfies Record<string, ToolAccess>;

export type ToolName = keyof typeof TOOL_ACCESS;

export function isToolName(name: unknown): name is ToolName {
  return typeof name === "string" && Object.hasOwn(TOOL_ACCESS, name);
}

/**
 * OpenAI Apps SDK per-tool `securitySchemes`. The MCP spec does not define
 * this field and other clients ignore it, so it is published in both modes.
 */
export function securitySchemes(tool: ToolName) {
  const access: ToolAccess = TOOL_ACCESS[tool];
  return access.auth === "none"
    ? [{ type: "noauth" as const }]
    : [{ type: "oauth2" as const, scopes: [...access.scopes] }];
}

export interface AuthenticatedUser {
  sub: string;
}

export type AccessDecision =
  | { allowed: true; user?: AuthenticatedUser }
  | { allowed: false; reason: "missing_token" | "insufficient_scope"; requiredScopes: readonly Scope[] };

/**
 * Decides whether a call to `tool` may proceed. Invalid tokens never get here:
 * optionalBearerAuth already rejected them with HTTP 401.
 */
export function checkAccess(tool: ToolName, authInfo: AuthInfo | undefined): AccessDecision {
  const access: ToolAccess = TOOL_ACCESS[tool];
  if (access.auth === "none") return { allowed: true };

  const sub = authInfo?.extra?.sub;
  if (!authInfo || typeof sub !== "string") {
    return { allowed: false, reason: "missing_token", requiredScopes: access.scopes };
  }
  if (!access.scopes.every((scope) => authInfo.scopes.includes(scope))) {
    return { allowed: false, reason: "insufficient_scope", requiredScopes: access.scopes };
  }
  return { allowed: true, user: { sub } };
}
