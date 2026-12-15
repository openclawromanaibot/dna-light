# DNA Light

A minimal, runtime-independent incident-to-L2 improvement loop for AI agents.

## MVP flow

1. Detect an explicit incident marker in an authenticated owner message.
2. Capture only that message and its corresponding bounded runtime log.
3. Make one model call to produce a concise proposed L2 instruction.
4. Pass the result to the existing authorized executor.
5. Pass the instruction to the host's existing authorized L2 executor through a thin runtime adapter.

## Boundaries

- L2 only. No writes to L0, L1, arbitrary code, or runtime configuration.
- No full conversation history.
- No multi-stage model review or proposal approval workflow.
- No proposal database, operation store, version registry, or new orchestrator.
- Runtime-specific message authentication, log retrieval, model access, and executor wiring belong in thin adapters.
- The core must not receive secrets or unrelated user data.

## Status

Core incident analysis and one-call instruction generation are implemented. L2 writes are deliberately delegated to the host's existing authorized executor. Tests are run through the external native validation process; GitHub Actions is not used. Runtime adapter and live validation remain open in [ROADMAP.md](ROADMAP.md).
