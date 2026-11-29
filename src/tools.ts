import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApiError, ORDER_STATUSES, orderSchema, priceSchema, VARIETIES, type ApiClient } from "./api.js";
import { securitySchemes, TOOL_ACCESS, type AuthenticatedUser, type ToolName } from "./auth/access.js";
import { authorizeTool, downstreamDenied } from "./auth/guard.js";
import { TokenExchangeError, type OboTokenExchanger } from "./auth/obo.js";
import type { Config } from "./config.js";

export interface ToolDeps {
  config: Config;
  api: ApiClient;
  /** Undefined when OBO is not configured; order tools then fail. */
  obo?: OboTokenExchanger;
}

function ok(structuredContent: Record<string, unknown>, summary: string): CallToolResult {
  return { content: [{ type: "text", text: summary }], structuredContent };
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

const UNAVAILABLE = "The lettuce service is unavailable right now. Try again in a moment.";

/** Same text as the archived server, built from the API's city list. */
async function unknownCity(api: ApiClient, input: string): Promise<CallToolResult> {
  const cities = await api.cities().catch(() => undefined);
  return toolError(
    `"${input}" is not a supported city.` + (cities ? ` Supported cities: ${cities.join(", ")}.` : ""),
  );
}

/**
 * Runs `call` with an API token for `user`, obtained through OBO with the
 * tool's scope, and maps failures to tool results:
 * - exchange rejected, API 401 or 403: the tool challenge (sign in again);
 * - API 404 when creating an order: the unknown city error (the only 404 there);
 * - API 422: the order was not accepted, with the API's validation detail;
 * - anything else: a generic tool error. Details go to the log only.
 */
async function withApiToken(
  deps: ToolDeps,
  tool: ToolName,
  user: AuthenticatedUser,
  authInfo: AuthInfo,
  call: (token: string) => Promise<CallToolResult>,
  context: { city?: string } = {},
): Promise<CallToolResult> {
  if (!deps.obo) {
    console.error(`${tool}: OBO token exchange is not configured (OBO_CLIENT_ID, OBO_CLIENT_SECRET)`);
    return toolError(UNAVAILABLE);
  }
  const access = TOOL_ACCESS[tool];
  const scope = access.auth === "oauth2" ? access.scopes.join(" ") : "";

  let token: string;
  try {
    token = await deps.obo.apiToken({ sub: user.sub, subjectToken: authInfo.token, scope });
  } catch (error) {
    console.error(`${tool}: ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof TokenExchangeError && error.kind === "rejected") {
      return downstreamDenied(deps.config, tool, "missing_token");
    }
    return toolError(UNAVAILABLE);
  }

  try {
    return await call(token);
  } catch (error) {
    console.error(`${tool}: ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof ApiError) {
      if (error.status === 401 || error.status === 403) {
        deps.obo.invalidate(user.sub, scope);
        return downstreamDenied(deps.config, tool, error.status === 401 ? "missing_token" : "insufficient_scope");
      }
      if (error.status === 404 && context.city !== undefined) {
        return unknownCity(deps.api, context.city);
      }
      if (error.status === 422) return toolError(`The order was not accepted${error.detail ? `: ${error.detail}` : "."}`);
    }
    return toolError(UNAVAILABLE);
  }
}

export function createMcpServer(deps: ToolDeps): McpServer {
  const { config, api } = deps;
  const server = new McpServer({ name: "comolechuga-mcp", version: "0.2.0" });

  server.registerTool(
    "get_lettuce_prices",
    {
      title: "Get lettuce prices",
      description:
        "Get current lettuce prices (mock data) in a Chilean city, per variety, in CLP. " +
        "Does not require sign-in.",
      inputSchema: {
        city: z.string().min(2).describe("Chilean city name, for example Santiago or Valparaíso."),
      },
      outputSchema: {
        city: z.string(),
        currency: z.literal("CLP"),
        prices: z.array(priceSchema),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: securitySchemes("get_lettuce_prices") },
    },
    async ({ city }) => {
      try {
        const result = await api.prices(city);
        const lines = result.prices.map((p) => `- ${p.variety}: $${p.unitPrice} CLP`).join("\n");
        return ok({ ...result }, `Lettuce prices in ${result.city} (mock data):\n${lines}`);
      } catch (error) {
        // /v1/prices returns 404 only for an unknown city.
        if (error instanceof ApiError && error.status === 404) {
          return unknownCity(api, city);
        }
        console.error(`get_lettuce_prices: ${error instanceof Error ? error.message : String(error)}`);
        return toolError(UNAVAILABLE);
      }
    },
  );

  server.registerTool(
    "create_lettuce_order",
    {
      title: "Create lettuce delivery order",
      description:
        "Create a delivery order of lettuces for the signed-in user (mock order, nothing is shipped). " +
        "Requires sign-in.",
      inputSchema: {
        city: z.string().min(2).describe("Chilean city where the order is delivered."),
        variety: z.enum(VARIETIES).describe("Lettuce variety."),
        quantity: z.number().int().min(1).max(50).describe("Number of lettuces, from 1 to 50."),
        address: z.string().min(5).max(200).describe("Delivery street address."),
      },
      outputSchema: { order: orderSchema },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { securitySchemes: securitySchemes("create_lettuce_order") },
    },
    async ({ city, variety, quantity, address }, extra) => {
      const auth = authorizeTool(config, "create_lettuce_order", extra.authInfo);
      if ("error" in auth) return auth.error;
      return withApiToken(
        deps,
        "create_lettuce_order",
        auth.user,
        extra.authInfo!,
        async (token) => {
          const order = await api.createOrder(token, { city, variety, quantity, address });
          return ok(
            { order },
            `Created order ${order.id}: ${quantity} ${variety} to ${address}, ${order.city}. ` +
              `Total $${order.total} CLP (includes $${order.shippingFee} shipping). Status: ${order.status}.`,
          );
        },
        { city },
      );
    },
  );

  server.registerTool(
    "list_lettuce_orders",
    {
      title: "List lettuce orders",
      description:
        "List the signed-in user's lettuce delivery orders and their status, newest first. Requires sign-in.",
      inputSchema: {
        status: z.enum(ORDER_STATUSES).optional().describe("Only return orders in this status."),
      },
      outputSchema: { orders: z.array(orderSchema) },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: securitySchemes("list_lettuce_orders") },
    },
    async ({ status }, extra) => {
      const auth = authorizeTool(config, "list_lettuce_orders", extra.authInfo);
      if ("error" in auth) return auth.error;
      return withApiToken(deps, "list_lettuce_orders", auth.user, extra.authInfo!, async (token) => {
        const orders = await api.listOrders(token, status);
        const summary = orders.length
          ? orders.map((o) => `- ${o.id}: ${o.quantity} ${o.variety} to ${o.city}, ${o.status}`).join("\n")
          : "No orders found.";
        return ok({ orders }, summary);
      });
    },
  );

  // Answered locally from the verified MCP token; no API call.
  server.registerTool(
    "whoami",
    {
      title: "Account profile",
      description: "Return a stable identifier for the signed-in account.",
      inputSchema: {},
      outputSchema: { id: z.string() },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: securitySchemes("whoami"), "openai/profile": true },
    },
    async (_args, extra) => {
      const auth = authorizeTool(config, "whoami", extra.authInfo);
      if ("error" in auth) return auth.error;
      return ok({ id: auth.user.sub }, `Signed in as ${auth.user.sub}.`);
    },
  );

  return server;
}
