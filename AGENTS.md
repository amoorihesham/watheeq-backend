## Agent profile
- Check command: `pnpm check` (stack up first with `pnpm infra:up`; from inside VS Code run it as `systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check`)
- Test commands: `pnpm vitest run --project unit`, `pnpm vitest run --project integration`, e2e profile `node test/profile/check-profile.ts before-restart` (against `compose.e2e.yaml`)
- Test layout: `*.test.ts` next to the file it tests in `src/`; cross-feature and contract-wide tests in `test/`; phase demos in `test/demo/`; shared helpers in `test/support/`
- Conventions: docs/codebase.md
- Default branch: dev
- Extras (each off unless set):
  - Cross-repo protocol: on - see ~/agentic/protocols/cross-repo.md
    - Side: backend
    - Product docs: ./docs
    - Contract: ./contracts/openapi.yaml
    - Peers: frontend=amoorihesham/watheeq-front
  - Phases: on - docs/phases
  - Autonomy: phase

## Repo rules
- Run full test runs and test loops outside VS Code's process tree (a terminal not started by VS Code, or `systemd-run --user`).
  VS Code's zero realtime timeout gets test workers killed with SIGKILL.
  Details in docs/codebase.md section 8.
