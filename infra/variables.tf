variable "image" {
  description = "Container image of the MCP server, pinned by digest (repo@sha256:...). Passed by CI."
  type        = string
}

variable "auth0_cli_login" {
  description = "Use the Auth0 CLI session instead of client credentials (local plans)."
  type        = bool
  default     = false
}
