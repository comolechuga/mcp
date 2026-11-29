# Auth0 objects owned by the MCP (contract section 7).

# --- Resource servers: tokens that ChatGPT (or the MCP Inspector) sends here --

resource "auth0_resource_server" "mcp" {
  for_each = local.resource_servers

  name        = each.value.name
  identifier  = each.value.identifier
  signing_alg = "RS256"

  # RFC 9068 JWT access tokens (`client_id` claim, `at+jwt` type).
  token_dialect        = "rfc9068_profile"
  token_lifetime       = 3600
  allow_offline_access = true

  # Third-party clients (ChatGPT, MCP Inspector) still see the consent screen.
  skip_consent_for_verifiable_first_party_clients = true

  # User tokens require an explicit client grant; no machine-to-machine access.
  subject_type_authorization {
    user {
      policy = "require_client_grant"
    }
    client {
      policy = "deny_all"
    }
  }
}

resource "auth0_resource_server_scopes" "mcp" {
  for_each = local.resource_servers

  resource_server_identifier = auth0_resource_server.mcp[each.key].identifier

  dynamic "scopes" {
    for_each = local.scopes
    content {
      name        = scopes.key
      description = scopes.value
    }
  }
}

# Default grant for every third-party client (CIMD and DCR), so new clients
# such as ChatGPT need no Auth0 changes.
resource "auth0_client_grant" "third_party" {
  for_each = local.resource_servers

  default_for  = "third_party_clients"
  audience     = auth0_resource_server.mcp[each.key].identifier
  subject_type = "user"
  scopes       = keys(local.scopes)

  depends_on = [auth0_resource_server_scopes.mcp]
}

# --- On-Behalf-Of: exchange an MCP token for an API token ---------------------

# Custom API client, one per MCP resource server. Auth0 accepts a subject
# token only if its audience is the client's resource_server_identifier, so
# local development has its own client. The identifier cannot change after
# creation.
resource "auth0_client" "obo" {
  for_each = local.resource_servers

  name                       = each.key == "prod" ? "comolechuga-mcp-obo" : "comolechuga-mcp-obo-local"
  description                = "On-Behalf-Of token exchange from ${each.value.identifier} to ${local.api_url}."
  app_type                   = "resource_server"
  resource_server_identifier = auth0_resource_server.mcp[each.key].identifier

  token_exchange {
    allow_any_profile_of_type = ["on_behalf_of_token_exchange"]
  }
}

resource "auth0_client_credentials" "obo" {
  for_each = local.resource_servers

  client_id             = auth0_client.obo[each.key].client_id
  authentication_method = "client_secret_post"
}

# The API resource server is owned by the api repository. Reading it makes a
# plan fail clearly while it does not exist yet.
data "auth0_resource_server" "api" {
  identifier = local.api_url
}

# Consumers request access: the OBO client's user grant to the API lives here.
resource "auth0_client_grant" "obo_api" {
  for_each = local.resource_servers

  client_id    = auth0_client.obo[each.key].client_id
  audience     = data.auth0_resource_server.api.identifier
  subject_type = "user"
  scopes       = keys(local.scopes)
}
