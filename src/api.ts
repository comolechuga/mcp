/**
 * Client for the lettuce API (contract section 8). The MCP holds no data: every
 * tool calls the API. Public routes are called without a token. Order routes
 * get an API token obtained through On-Behalf-Of token exchange (./auth/obo.ts).
 *
 * The API speaks snake_case (FastAPI defaults). The tools keep their own
 * camelCase schemas, so responses are mapped here and the tools never see the
 * API's field names.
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

// --- API wire format (snake_case), mapped to the tool schemas above. --------

const apiPricesSchema = z
  .object({
    city: z.string(),
    currency: z.literal("CLP"),
    prices: z.array(z.object({ variety: z.enum(VARIETIES), unit_price: z.number() })),
  })
  .transform(
    (p): Prices => ({
      city: p.city,
      currency: p.currency,
      prices: p.prices.map((price) => ({ variety: price.variety, unitPrice: price.unit_price })),
    }),
  );

const apiOrderSchema = z
  .object({
    id: z.string(),
    city: z.string(),
    variety: z.enum(VARIETIES),
    quantity: z.number().int(),
    address: z.string(),
    unit_price: z.number(),
    shipping_fee: z.number(),
    total: z.number(),
    currency: z.literal("CLP"),
    status: z.enum(ORDER_STATUSES),
    created_at: z.string(),
    created_by: z.object({ client_id: z.string(), actor: z.string().nullish() }),
  })
  .transform(
    (o): Order => ({
      id: o.id,
      city: o.city,
      variety: o.variety,
      quantity: o.quantity,
      address: o.address,
      unitPrice: o.unit_price,
      shippingFee: o.shipping_fee,
      total: o.total,
      currency: o.currency,
      status: o.status,
      createdAt: o.created_at,
      createdBy: {
        clientId: o.created_by.client_id,
        ...(o.created_by.actor ? { actor: o.created_by.actor } : {}),
      },
    }),
  );

/**
 * FastAPI error body: `detail` is a string, or for validation errors (422) a
 * list of `{ loc, msg }`.
 */
const apiErrorSchema = z.object({
  detail: z.union([
    z.string(),
    z.array(z.object({ loc: z.array(z.union([z.string(), z.number()])), msg: z.string() })),
  ]),
});

function detailText(body: unknown): string | undefined {
  const parsed = apiErrorSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const { detail } = parsed.data;
  if (typeof detail === "string") return detail;
  // Drop the "body" prefix FastAPI puts in front of request body fields.
  return detail.map((e) => `${e.loc.filter((part) => part !== "body").join(".")}: ${e.msg}`).join("; ");
}

/** A non-2xx API response, or a response that does not match the contract. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** `detail` of the error body, as text meant for humans. */
    readonly detail: string | undefined,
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
    return z.array(z.string()).parse(body);
  }

  async prices(city: string): Promise<Prices> {
    const body = await this.request("GET", `/v1/prices?${new URLSearchParams({ city })}`);
    return apiPricesSchema.parse(body);
  }

  async listOrders(token: string, status?: OrderStatus): Promise<Order[]> {
    const query = status ? `?${new URLSearchParams({ status })}` : "";
    const body = await this.request("GET", `/v1/orders${query}`, { token });
    return z.array(apiOrderSchema).parse(body);
  }

  async createOrder(token: string, order: NewOrder): Promise<Order> {
    const body = await this.request("POST", "/v1/orders", { token, body: order });
    return apiOrderSchema.parse(body);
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
      const detail = detailText(body);
      throw new ApiError(
        response.status,
        detail,
        `${method} ${path} returned ${response.status}` + (detail ? `: ${detail}` : ""),
      );
    }
    return body;
  }
}
