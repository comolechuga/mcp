# Platform outputs (docs/contracts.md section 5 in the platform repository).
data "terraform_remote_state" "platform" {
  backend = "gcs"
  config = {
    bucket = "lettuce-mcp-tfstate"
    prefix = "platform"
  }
}

locals {
  platform   = data.terraform_remote_state.platform.outputs
  project_id = local.platform.project_id
  region     = local.platform.region
  issuer     = local.platform.auth0_issuer

  public_url = "https://${local.platform.hosts.mcp}"
  api_url    = "https://${local.platform.hosts.api}"

  # The OAuth resource identifier of this server is its /mcp endpoint URL.
  # "local" serves `npm run dev` / docker compose on http://localhost:8080.
  resource_servers = {
    prod = {
      name       = "comolechuga MCP"
      identifier = "${local.public_url}/mcp"
    }
    local = {
      name       = "comolechuga MCP (local)"
      identifier = "http://localhost:8080/mcp"
    }
  }

  # Same scope strings as the API (contract section 7).
  scopes = {
    "orders:read"  = "Read your lettuce orders"
    "orders:write" = "Place lettuce orders on your behalf"
  }
}
