/**
 * RFC 6750 `Bearer` challenge, the `WWW-Authenticate` value both challenge
 * modes send. The modes differ in where it travels: an HTTP header for the MCP
 * spec, a tool result `_meta` field for ChatGPT. See ./mode.ts.
 */
export interface BearerChallenge {
  /** RFC 9728 protected resource metadata URL. */
  resourceMetadata: string;
  /** RFC 6750 error code. Omitted when the request carried no token at all. */
  error?: "invalid_token" | "insufficient_scope";
  errorDescription?: string;
  /** Scopes needed for the current operation. */
  scopes?: readonly string[];
}

export function bearerChallenge(challenge: BearerChallenge): string {
  const params = [`resource_metadata="${challenge.resourceMetadata}"`];
  if (challenge.error) params.push(`error="${challenge.error}"`);
  if (challenge.errorDescription) params.push(`error_description="${quote(challenge.errorDescription)}"`);
  if (challenge.scopes?.length) params.push(`scope="${challenge.scopes.join(" ")}"`);
  return `Bearer ${params.join(", ")}`;
}

function quote(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}
