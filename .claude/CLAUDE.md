# Conventions

- All code, comments, docs and commit messages are in English.
- Commit directly to `main`; there are no pull requests. CI deploys every push to `main`.
- Never run `terraform apply` or `destroy` locally. Only `terraform plan -var auth0_cli_login=true -var image=<image>` and read-only commands.
- Contracts between repositories live in `docs/contracts.md` of the `platform` repository. Change it before changing an interface.
- The MCP holds no data: every tool calls the API. Never forward the caller's token to the API; use the On-Behalf-Of exchange in `src/auth/obo.ts`.
- Tool access rules live only in `src/auth/access.ts`. The two challenge modes are described in `src/auth/mode.ts`.
- Run `npm run typecheck && npm test` and `terraform fmt -recursive` before committing.
