/**
 * Client for the lettuce API (contract section 8). The MCP holds no data: every
 * tool calls the API. Public routes are called without a token. Order routes
 * get an API token obtained through On-Behalf-Of token exchange (./auth/obo.ts).
 */
import { z } from "zod";

export const VARIETIES = ["escarola", "costina", "hidroponica", "morada"] as const;
export type Variety = (typeof VARIETIES)[number];

export const ORDER_STATUSES = ["pending", "shipped", "delivered"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const priceSchema = z.object({
  variety: z.enum(VARIETIES),
  unitPrice: z.number().describe("Price per lettuce in CLP."),
});

export const pricesSchema = z.object({
  city: z.string(),
  currency: z.literal("CLP"),
  prices: z.array(priceSchema),
});
export type Prices = z.infer<typeof pricesSchema>;

export const orderSchema = z.object({
  id: z.string(),
  city: z.string(),
  variety: z.enum(VARIETIES),
  quantity: z.number().int(),
  address: z.string(),
  unitPrice: z.number(),
  shippingFee: z.number(),
  total: z.number(),
  currency: z.literal("CLP"),
  status: z.enum(ORDER_STATUSES),
  createdAt: z.string().describe("ISO 8601 timestamp."),
  createdBy: z
    .object({
      clientId: z.string().describe("Client that called the API (the MCP On-Behalf-Of client)."),
      actor: z.string().optional().describe("Original client the user signed in with, for example ChatGPT."),
    })
    .optional(),
});
export type Order = z.infer<typeof orderSchema>;

export interface NewOrder {
  city: string;
  variety: Variety;
  quantity: number;
  address: string;
}

/** A non-2xx API response, or a response that does not match the contract. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** `error` field of the JSON error body, when present. */
    readonly code: string | undefined,
    /** `message` field of the JSON error body, meant for humans. */
    readonly apiMessage: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async cities(): Promise<string[]> {
    const body = await this.request("GET", "/v1/cities");
    return z.object({ cities: z.array(z.string()) }).parse(body).cities;
  }

  async prices(city: string): Promise<Prices> {
    const body = await this.request("GET", `/v1/prices?${new URLSearchParams({ city })}`);
    return pricesSchema.parse(body);
  }

  async listOrders(token: string, status?: OrderStatus): Promise<Order[]> {
    const query = status ? `?${new URLSearchParams({ status })}` : "";
    const body = await this.request("GET", `/v1/orders${query}`, { token });
    return z.object({ orders: z.array(orderSchema) }).parse(body).orders;
  }

  async createOrder(token: string, order: NewOrder): Promise<Order> {
    const body = await this.request("POST", "/v1/orders", { token, body: order });
    return z.object({ order: orderSchema }).parse(body).order;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    options: { token?: string; body?: unknown } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";

    const response = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(10_000),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = z.object({ error: z.string(), message: z.string().optional() }).safeParse(body);
      throw new ApiError(
        response.status,
        error.success ? error.data.error : undefined,
        error.success ? error.data.message : undefined,
        `${method} ${path} returned ${response.status}` +
          (error.success ? ` ${error.data.error}: ${error.data.message ?? ""}` : ""),
      );
    }
    return body;
  }
}
