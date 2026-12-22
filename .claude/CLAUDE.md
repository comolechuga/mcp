# Conventions

- All code, comments, docs and commit messages are in English.
- Commit directly to `main`; there are no pull requests. The `deploy` workflow is currently disabled in GitHub, so a push does not deploy. When it is enabled, CI deploys every push to `main`.
- Never run `terraform apply` or `destroy` locally. Only `terraform plan -var auth0_cli_login=true -var image=<image>` and read-only commands.
- Contracts between repositories live in `docs/contracts.md` of the `platform` repository. Change it before changing an interface.
- The MCP holds no data: every tool calls the API. Never forward the caller's token to the API; use the On-Behalf-Of exchange in `app/obo.py`.
- Follow FastMCP's documented patterns. Sign-in is for the whole server (`RemoteAuthProvider`); there is no client-specific auth code.
- Run `uv run ruff format . && uv run ruff check . && uv run pytest` and `terraform fmt -recursive` before committing.
