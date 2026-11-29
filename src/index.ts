import { ApiClient } from "./api.js";
import { createApp } from "./app.js";
import { OboTokenExchanger } from "./auth/obo.js";
import { TokenVerifier } from "./auth/token.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const verifier = new TokenVerifier(config);
const api = new ApiClient(config.apiBaseUrl);
const obo = config.obo ? new OboTokenExchanger(config.obo) : undefined;

createApp({ config, api, obo }, verifier).listen(config.port, () => {
  console.log(
    `comolechuga-mcp listening on :${config.port} (resource ${config.resourceUrl}, ` +
      `auth ${verifier.enabled ? `enabled, issuer ${config.issuer}` : "disabled"}, ` +
      `challenge mode ${config.authChallengeMode}, API ${config.apiBaseUrl}, ` +
      `OBO ${config.obo ? `client ${config.obo.clientId}` : "not configured"})`,
  );
});
