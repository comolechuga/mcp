/**
 * Tool handler side of authorization, called at the start of every protected
 * tool. The server checks access on every call in both modes, whatever was
 * advertised to the client. See ./mode.ts.
 *
 * It also turns a downstream rejection (the token exchange or the API refused
 * the user's credentials) into the same challenge as a local denial.
 */
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import { checkAccess, TOOL_ACCESS, type AccessDecision, type AuthenticatedUser, type ToolAccess, type ToolName } from "./access.js";
import { chatgptToolChallenge } from "./chatgpt.js";

export function authorizeTool(
  config: Config,
  tool: ToolName,
  authInfo: AuthInfo | undefined,
): { user: AuthenticatedUser } | { error: CallToolResult } {
  const decision = checkAccess(tool, authInfo);
  if (decision.allowed) {
    if (!decision.user) throw new Error(`authorizeTool called for public tool ${tool}`);
    return { user: decision.user };
  }

  switch (config.authChallengeMode) {
    case "chatgpt":
      // The challenge is the tool error itself.
      return { error: chatgptToolChallenge(config, decision) };
    case "mcp-spec":
      // mcpSpecChallenge already answered HTTP 401 or 403 before dispatch, so
      // a denied call here means that middleware did not run. Fail closed.
      return {
        error: { isError: true, content: [{ type: "text", text: "Not authorized to use this tool." }] },
      };
  }
}

/**
 * Tool result for a call that passed the local check but was refused
 * downstream: Auth0 rejected the token exchange, or the API answered 401 or
 * 403. In "chatgpt" mode it is the same challenge as a missing scope, so
 * ChatGPT runs account linking again. In "mcp-spec" mode the HTTP response is
 * already committed by the transport, so it can only be a tool error; the
 * client has to sign in again on its own (MCP Inspector: --relogin).
 */
export function downstreamDenied(
  config: Config,
  tool: ToolName,
  reason: Extract<AccessDecision, { allowed: false }>["reason"],
): CallToolResult {
  const access: ToolAccess = TOOL_ACCESS[tool];
  const requiredScopes = access.auth === "oauth2" ? access.scopes : [];
  switch (config.authChallengeMode) {
    case "chatgpt":
      return chatgptToolChallenge(config, { allowed: false, reason, requiredScopes });
    case "mcp-spec":
      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              "The lettuce API did not accept your sign-in for this action. Sign in again" +
              (requiredScopes.length ? ` and grant ${requiredScopes.join(" ")}.` : "."),
          },
        ],
      };
  }
}
