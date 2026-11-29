import { parseMtlsMode, type MtlsMode } from "./auth/mtls-mode.js";
import { parseAuthChallengeMode, type AuthChallengeMode } from "./auth/mode.js";

/** Path of the MCP endpoint. Also part of the OAuth resource identifier. */
export const MCP_PATH = "/mcp";

export interface OboConfig {
  /** Auth0 token endpoint, `${issuer}oauth/token`. */
  tokenUrl: string;
  /** Custom API client linked to this server's resource server. */
  clientId: string;
  clientSecret: string;
  /** Audience of the exchanged tokens: the API identifier. */
  audience: string;
}

export interface Config {
  port: number;
  /** Public origin of this server, without a trailing slash. */
  publicUrl: string;
  /** Canonical URL of the MCP endpoint; the OAuth resource identifier. */
  resourceUrl: string;
  /** Auth0 issuer (with trailing slash). Empty disables protected tools. */
  issuer: string;
  /** Expected `aud` of access tokens. */
  audience: string;
  /** How sign-in and scope challenges reach the client. See auth/mode.ts. */
  authChallengeMode: AuthChallengeMode;
  /** Client certificate (mTLS) check for ChatGPT. See auth/client-cert.ts. */
  mtlsMode: MtlsMode;
  /** Base URL of the lettuce API, without a trailing slash. */
  apiBaseUrl: string;
  /** On-Behalf-Of token exchange. Undefined disables the order tools. */
  obo?: OboConfig;
}

export const DEFAULT_API_BASE_URL = "https://api.comolechuga.cl";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8080);
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, "");
  const resourceUrl = `${publicUrl}${MCP_PATH}`;
  const issuer = env.AUTH0_ISSUER ?? "";
  const apiBaseUrl = (env.API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/+$/, "");

  const clientId = env.OBO_CLIENT_ID ?? "";
  const clientSecret = env.OBO_CLIENT_SECRET ?? "";
  const obo =
    issuer && clientId && clientSecret
      ? {
          tokenUrl: new URL("oauth/token", issuer).toString(),
          clientId,
          clientSecret,
          audience: env.API_AUDIENCE || DEFAULT_API_BASE_URL,
        }
      : undefined;

  return {
    port,
    publicUrl,
    resourceUrl,
    issuer,
    audience: env.AUTH0_AUDIENCE || resourceUrl,
    authChallengeMode: parseAuthChallengeMode(env.AUTH_CHALLENGE_MODE),
    mtlsMode: parseMtlsMode(env.MTLS_MODE),
    apiBaseUrl,
    obo,
  };
}
