import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { requireChatGptClientCert } from "./auth/client-cert.js";
import { mcpSpecChallenge } from "./auth/mcp-spec.js";
import { optionalBearerAuth, PROTECTED_RESOURCE_METADATA_PATH, protectedResourceMetadata, type TokenVerifier } from "./auth/token.js";
import { MCP_PATH } from "./config.js";
import { createMcpServer, type ToolDeps } from "./tools.js";

export function createApp(deps: ToolDeps, verifier: TokenVerifier): express.Express {
  const { config } = deps;
  const app = express();
  app.disable("x-powered-by");
  // Only the exact /mcp path is the MCP endpoint; /mcp/ is not found.
  app.set("strict routing", true);
  // Transport-level check first: in production only ChatGPT gets past this.
  app.use(requireChatGptClientCert(config.mtlsMode));
  app.use(express.json({ limit: "1mb" }));

  // RFC 9728 metadata, only at the location derived from the resource URL.
  app.get(PROTECTED_RESOURCE_METADATA_PATH, (_req, res) => {
    res.json(protectedResourceMetadata(config));
  });

  // Auth middleware for the MCP endpoint. Both modes reject invalid tokens
  // with HTTP 401. Only "mcp-spec" also rejects protected tool calls at the
  // HTTP level. In "chatgpt" mode the tool handler returns the challenge.
  // See auth/mode.ts.
  const auth: express.RequestHandler[] = [optionalBearerAuth(config, verifier)];
  if (config.authChallengeMode === "mcp-spec") auth.push(mcpSpecChallenge(config));

  // Stateless Streamable HTTP: a fresh server and transport per request.
  app.post(MCP_PATH, ...auth, async (req, res) => {
    const server = createMcpServer(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("Error handling MCP request", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.all(MCP_PATH, (_req, res) => {
    res.status(405).set("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed" },
      id: null,
    });
  });

  // Everything else, including the root and the bare well-known path, is not found.
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  return app;
}
