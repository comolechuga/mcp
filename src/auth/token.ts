/**
 * Shared by both challenge modes: protected resource metadata, access token
 * verification, and the transport-level rejection of invalid tokens.
 */
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { MCP_PATH, type Config } from "../config.js";
import { SCOPES } from "./access.js";
import { bearerChallenge } from "./www-authenticate.js";

/**
 * RFC 9728 metadata location for the resource `<publicUrl>/mcp`: the well-known
 * suffix inserted before the resource path. Not served at the bare suffix.
 */
export const PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;

export function protectedResourceMetadataUrl(config: Config): string {
  return `${config.publicUrl}${PROTECTED_RESOURCE_METADATA_PATH}`;
}

/** RFC 9728 protected resource metadata. */
export function protectedResourceMetadata(config: Config) {
  return {
    resource: config.resourceUrl,
    authorization_servers: config.issuer ? [config.issuer] : [],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ["header"],
  };
}

export class TokenVerifier {
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly config: Config) {
    if (config.issuer) {
      this.jwks = createRemoteJWKSet(new URL(".well-known/jwks.json", config.issuer));
    }
  }

  get enabled(): boolean {
    return this.jwks !== undefined;
  }

  /** Verifies signature, issuer, audience and expiry. Throws on failure. */
  async verify(token: string): Promise<AuthInfo> {
    if (!this.jwks) {
      throw new Error("Authentication is not configured on this server");
    }
    const { payload } = await jwtVerify(token, this.jwks, {
      issuer: this.config.issuer,
      audience: this.config.audience,
      algorithms: ["RS256"],
    });
    if (!payload.sub) {
      throw new Error("Token has no subject");
    }
    return {
      token,
      clientId: clientIdOf(payload),
      scopes: scopesOf(payload),
      expiresAt: payload.exp,
      resource: new URL(this.config.resourceUrl),
      extra: { sub: payload.sub },
    };
  }
}

function clientIdOf(payload: JWTPayload): string {
  const value = payload.client_id ?? payload.azp;
  return typeof value === "string" ? value : "";
}

function scopesOf(payload: JWTPayload): string[] {
  const scope = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
  const permissions = Array.isArray(payload.permissions) ? payload.permissions.map(String) : [];
  return [...new Set([...scope, ...permissions])].filter(Boolean);
}

/**
 * Optional bearer authentication for a server that mixes public and protected
 * tools. Requests without a token continue anonymously, because the public
 * tool must work without signing in. Requests with an invalid or expired token
 * get HTTP 401 with an `invalid_token` challenge. Both the MCP spec and ChatGPT
 * expect this, so it is the same in both challenge modes.
 */
export function optionalBearerAuth(config: Config, verifier: TokenVerifier) {
  return async (req: Request & { auth?: AuthInfo }, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header) return next();

    const [scheme, token] = header.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) {
      rejectInvalidToken(config, res, "Malformed Authorization header");
      return;
    }
    try {
      req.auth = await verifier.verify(token);
      next();
    } catch (error) {
      rejectInvalidToken(config, res, error instanceof Error ? error.message : "Invalid token");
    }
  };
}

function rejectInvalidToken(config: Config, res: Response, detail: string): void {
  const description = "Invalid or expired token";
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      bearerChallenge({
        resourceMetadata: protectedResourceMetadataUrl(config),
        error: "invalid_token",
        errorDescription: description,
      }),
    )
    .json({ error: "invalid_token", error_description: `${description}: ${detail}` });
}
