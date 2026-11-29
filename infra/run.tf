# The production OBO client secret, mounted into Cloud Run as OBO_CLIENT_SECRET.
# run-mcp reads it through its project-level roles/secretmanager.secretAccessor
# (granted by platform).
resource "google_secret_manager_secret" "obo_client_secret" {
  secret_id = "mcp-obo-client-secret"

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "obo_client_secret" {
  secret      = google_secret_manager_secret.obo_client_secret.id
  secret_data = auth0_client_credentials.obo["prod"].client_secret
}

resource "google_cloud_run_v2_service" "mcp" {
  # The platform serverless NEG refers to this exact name.
  name                = "mcp"
  location            = local.region
  ingress             = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  deletion_protection = false

  template {
    service_account = local.platform.runtime_service_accounts.mcp

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    containers {
      image = var.image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = true
      }

      env {
        name  = "PUBLIC_URL"
        value = local.public_url
      }
      env {
        name  = "AUTH0_ISSUER"
        value = local.issuer
      }
      env {
        name  = "AUTH0_AUDIENCE"
        value = auth0_resource_server.mcp["prod"].identifier
      }
      env {
        # ChatGPT only links accounts per tool from tool result challenges.
        # See src/auth/mode.ts.
        name  = "AUTH_CHALLENGE_MODE"
        value = "chatgpt"
      }
      env {
        # Only ChatGPT (OpenAI-managed client certificate) may connect.
        # See src/auth/client-cert.ts. Verified with ChatGPT traffic in observe mode.
        name  = "MTLS_MODE"
        value = "enforce"
      }
      env {
        name  = "API_BASE_URL"
        value = local.api_url
      }
      env {
        name  = "API_AUDIENCE"
        value = data.auth0_resource_server.api.identifier
      }
      env {
        name  = "OBO_CLIENT_ID"
        value = auth0_client.obo["prod"].client_id
      }
      env {
        name = "OBO_CLIENT_SECRET"
        value_source {
          secret_key_ref {
            secret = google_secret_manager_secret.obo_client_secret.secret_id
            # Pinned, so a new secret version rolls out a new revision.
            version = google_secret_manager_secret_version.obo_client_secret.version
          }
        }
      }
    }
  }

  # The grant must exist before the server can exchange tokens.
  depends_on = [auth0_client_grant.obo_api]
}

# Public invocation through the load balancer, which sends no Google identity.
# Protection is OAuth inside the server.
resource "google_cloud_run_v2_service_iam_member" "public_invoker" {
  name     = google_cloud_run_v2_service.mcp.name
  location = google_cloud_run_v2_service.mcp.location
  role     = "roles/run.invoker"
  member   = "allUsers"
}
