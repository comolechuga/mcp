from functools import lru_cache
from typing import Literal

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

MCP_PATH = "/mcp"


class Settings(BaseSettings):
    """Read from environment variables, e.g. `PUBLIC_URL` for `public_url`, or `.env`."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    public_url: str = "http://localhost:8080"
    """Public origin of this server. The OAuth resource is `{public_url}/mcp`."""
    auth0_issuer: str = "https://comolechuga-dev.us.auth0.com/"
    """Auth0 issuer, with trailing slash."""
    mtls_mode: Literal["off", "observe", "enforce"] = "off"
    """Client certificate check for ChatGPT. See client_cert.py."""
    api_base_url: str = "https://api.comolechuga.cl"
    api_audience: str = "https://api.comolechuga.cl"
    obo_client_id: str = ""
    """Auth0 client for the On-Behalf-Of exchange (see obo.py)."""
    obo_client_secret: SecretStr = SecretStr("")

    @property
    def resource_url(self) -> str:
        """OAuth resource identifier: the audience of tokens sent to this server."""
        return f"{self.public_url.rstrip('/')}{MCP_PATH}"


@lru_cache
def get_settings() -> Settings:
    return Settings()
