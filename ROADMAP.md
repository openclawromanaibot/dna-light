# DNA Light roadmap

## Goal

A working, minimal loop that turns an explicitly marked owner incident into one concise L2 instruction and applies it through the existing authorized runtime mechanism.

## Stages

- [x] Repository foundation and scope boundaries.
- [x] Core incident marker detection and bounded message/log prompt.
- [x] One-call instruction generation with strict output validation.
- [x] Runtime-neutral orchestration contract and fail-closed sequencing.
- [x] OpenClaw plugin adapter: owner allowlist, current-turn log capture, host model API, internal event handoff, and committed Skill Workshop confirmation.
- [x] Focused unit tests for core and runtime orchestration.
- [x] Full Node test suite: 17/17 passed on Node 22.16.0 at the current PR head.
- [ ] Native validation through Hermes on the VPS (no GitHub Actions).
- [ ] End-to-end validation in the target OpenClaw runtime.

## Out of scope

Full session history, multiple model analysis calls, proposal storage, approval lifecycle, version registry, new orchestration, L0/L1/code mutation, and a duplicate L2 file writer.

## Acceptance

A marked direct owner message and only its corresponding completed-turn messages produce one bounded L2 instruction through exactly one analysis model call. The existing Skill Workshop executor applies the instruction to one relevant existing learned skill. Success is reported only after the host confirms the committed skill update. Unmarked messages, unauthenticated messages, unavailable logs, invalid model output, unavailable executor capability, or an unconfirmed update cause no successful activation.

Runtime integration is not considered complete until verified in the actual target runtime.
