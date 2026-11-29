/**
 * Auth0 On-Behalf-Of token exchange (RFC 8693, contract section 9).
 *
 * The MCP never forwards the caller's token to the API. It exchanges the token
 * (audience: this MCP) for an API token (audience: the API) for the same user,
 * with only the scope the tool needs. Auth0 adds an `act` claim naming this
 * server's OBO client and the original client (for example ChatGPT).
 *
 * Exchanged tokens are cached in memory per (sub, scope) until 60 s before
 * they expire. The cache is per instance; Cloud Run scales to zero, so it is
 * short-lived anyway.
 */
import { decodeJwt } from "jose";
import { z } from "zod";
import type { OboConfig } from "../config.js";

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** Exchanged tokens are reused until this long before they expire. */
export const REFRESH_MARGIN_MS = 60_000;

/**
 * Why an exchange failed:
 * - `rejected`: Auth0 refused the caller's token or the user's grant (4xx
 *   other than 401). Signing in again can fix it, so tools answer with the
 *   sign-in challenge.
 * - `unavailable`: misconfiguration (bad client credentials) or an outage.
 *   Signing in again does not help, so tools answer with a plain tool error.
 */
export class TokenExchangeError extends Error {
  constructor(
    readonly kind: "rejected" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "TokenExchangeError";
  }
}

// OAuth errors caused by this server's configuration, not by the user's token.
const SERVER_SIDE_ERRORS = new Set(["invalid_client", "unauthorized_client", "server_error", "temporarily_unavailable"]);

const tokenResponseSchema = z.object({
  access_token: z.string(),
  expires_in: z.number().optional(),
});

interface CachedToken {
  token: string;
  /** Epoch milliseconds after which the token is exchanged again. */
  refreshAt: number;
}

export interface ExchangeRequest {
  /** User the token belongs to: the verified `sub` of the caller's token. */
  sub: string;
  /** The caller's access token for this MCP. */
  subjectToken: string;
  /** Space-separated scopes to request for the API. */
  scope: string;
}

export class OboTokenExchanger {
  private readonly cache = new Map<string, CachedToken>();
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(
    private readonly config: OboConfig,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns an API access token for the request's user and scope. */
  async apiToken(request: ExchangeRequest): Promise<string> {
    const key = cacheKey(request.sub, request.scope);
    const cached = this.cache.get(key);
    if (cached && this.now() < cached.refreshAt) return cached.token;

    // Concurrent calls for the same user and scope share one exchange.
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = this.exchange(request).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  /** Drops a cached token, for example after the API rejected it. */
  invalidate(sub: string, scope: string): void {
    this.cache.delete(cacheKey(sub, scope));
  }

  private async exchange(request: ExchangeRequest): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchFn(this.config.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          grant_type: TOKEN_EXCHANGE_GRANT,
          subject_token_type: ACCESS_TOKEN_TYPE,
          subject_token: request.subjectToken,
          requested_token_type: ACCESS_TOKEN_TYPE,
          audience: this.config.audience,
          scope: request.scope,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new TokenExchangeError("unavailable", `Token exchange request failed: ${String(error)}`);
    }

    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = z.object({ error: z.string() }).safeParse(body).data?.error;
      // Auth0 answers a wrong client secret with 401 access_denied, so a 401
      // means this server's credentials, never the user's token.
      const serverSide = response.status >= 500 || response.status === 401 || (code && SERVER_SIDE_ERRORS.has(code));
      const kind = serverSide ? "unavailable" : "rejected";
      // Never log the response body verbatim: keep it to the error code.
      throw new TokenExchangeError(kind, `Token exchange returned ${response.status} ${code ?? "(no error code)"}`);
    }

    const parsed = tokenResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new TokenExchangeError("unavailable", "Token exchange response has no access_token");
    }
    const { access_token: token, expires_in: expiresIn } = parsed.data;
    const expiresAt = expiryOf(token) ?? (expiresIn !== undefined ? this.now() + expiresIn * 1000 : undefined);
    if (expiresAt !== undefined) {
      this.prune();
      this.cache.set(cacheKey(request.sub, request.scope), { token, refreshAt: expiresAt - REFRESH_MARGIN_MS });
    }
    return token;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.cache) {
      if (now >= entry.refreshAt) this.cache.delete(key);
    }
  }
}

function cacheKey(sub: string, scope: string): string {
  return JSON.stringify([sub, scope]);
}

/** `exp` of a JWT access token in epoch milliseconds, if readable. */
function expiryOf(token: string): number | undefined {
  try {
    const { exp } = decodeJwt(token);
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}
