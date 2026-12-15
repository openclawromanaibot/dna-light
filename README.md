# DNA Light

A minimal, runtime-independent incident-to-L2 improvement loop for AI agents.

## MVP flow

1. Detect an explicit incident marker in the incoming message.
2. Authenticate the owner through the host runtime.
3. Resolve only the corresponding runtime log.
4. Make one model call to produce a concise proposed L2 instruction.
5. Pass the instruction to the host's existing authorized L2 executor.

## Runtime contract

The core exposes `runIncident({ event, host })`. The host supplies four capabilities:
- `authenticateOwner(event)` — validate the sender against live host identity/owner configuration and return an opaque `logRef`.
- `readRuntimeLog(logRef)` — return only the log corresponding to that authenticated message.
- `complete(request)` — call the host's existing model API.
- `applyL2(instruction, identity)` — invoke the host's existing authorized L2 executor.

The core owns the sequence and fail-closed behavior. It does not implement authentication, log discovery, model credentials, file writes, backups, or authorization. The executor must independently enforce its existing authorization and recovery rules.

## Boundaries

- L2 only. No writes to L0, L1, arbitrary code, or runtime configuration.
- No full conversation history.
- No multi-stage model review or proposal approval workflow.
- No proposal database, operation store, version registry, or new orchestrator.
- Runtime-specific message authentication, log retrieval, model access, and executor wiring belong in thin adapters.
- The core must not receive secrets or unrelated user data.

## Status

Core incident analysis and runtime-neutral orchestration are implemented with focused unit tests. The actual OpenClaw adapter, native VPS validation, and live end-to-end acceptance remain open in [ROADMAP.md](ROADMAP.md). GitHub Actions is not used.
