Side: backend
Product docs: ./docs
Contract: ./contracts/openapi.yaml
Peers: frontend=amoorihesham/watheeq-front
Autonomy: phase
Codebase: ./docs/codebase.md

Rule: run full test runs and test loops outside VS Code's process tree (a terminal not started by VS Code, or `systemd-run --user`); VS Code's zero realtime timeout gets test workers killed with SIGKILL. Details in docs/codebase.md section 8.
