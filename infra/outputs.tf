output "service_uri" {
  description = "run.app URL (not reachable from the internet; traffic enters through the load balancer)."
  value       = google_cloud_run_v2_service.mcp.uri
}

output "resource_servers" {
  value = { for k, rs in auth0_resource_server.mcp : k => rs.identifier }
}

output "obo_client_id" {
  description = "Production OBO client (comolechuga-mcp-obo)."
  value       = auth0_client.obo["prod"].client_id
}

# For local development (.env): OBO_CLIENT_ID and OBO_CLIENT_SECRET.
output "obo_local_client_id" {
  value = auth0_client.obo["local"].client_id
}

output "obo_local_client_secret" {
  value     = auth0_client_credentials.obo["local"].client_secret
  sensitive = true
}
