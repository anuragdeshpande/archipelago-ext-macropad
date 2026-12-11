## Agent skills

### Issue tracker

Issues live in GitHub Issues and are managed with `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the canonical triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

This is a single-context repository with root `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.

### CI/CD & local self-hosted runners (STRICT)

**NEVER trigger, push to, or run CI/CD pipelines on GitHub-hosted cloud runners** (`macos-*`, `macos-26`, `ubuntu-*`, `windows-*`).

1. **All workflows must target local self-hosted runners**: Every `.github/workflows/*.yml` file in this repository MUST specify `runs-on: [self-hosted, ...]` (e.g., `[self-hosted, macOS, ARM64]` for macOS builds; `[self-hosted, Windows, X64]` when a local Windows runner is registered).
2. **Mandatory pre-push & pre-release runner gate**: Before ANY `git push` or release tag push (`v*`), inspect all workflow `runs-on:` fields (`rg "runs-on:" .github/workflows/`) and verify at least one local self-hosted runner is online (`gh api repos/anuragdeshpande/archipelago-ext-macropad/actions/runners`). If any workflow targets a GitHub cloud runner or no online local runner exists, STOP—do not push until the workflows use `[self-hosted, ...]` and the local runner is online.
