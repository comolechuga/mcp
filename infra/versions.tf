terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
    auth0 = {
      source  = "auth0/auth0"
      version = "~> 1.63"
    }
  }

  backend "gcs" {
    bucket = "lettuce-mcp-tfstate"
    prefix = "mcp"
  }
}

provider "google" {
  project = local.project_id
  region  = local.region

  billing_project       = local.project_id
  user_project_override = true
}

# CI passes AUTH0_CLIENT_ID and AUTH0_CLIENT_SECRET (client terraform-ci).
# Local plans use the Auth0 CLI session: -var auth0_cli_login=true.
provider "auth0" {
  domain    = "comolechuga-dev.us.auth0.com"
  cli_login = var.auth0_cli_login
}
