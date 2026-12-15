# DNA Light roadmap

## Goal

A working, minimal loop that turns an explicitly marked owner incident into one concise L2 instruction and applies it through the host's existing authorized executor.

## Stages

- [x] Repository foundation and scope boundaries.
- [x] Core incident marker detection and bounded message/log prompt.
- [x] One-call instruction generation with strict output validation.
- [x] Runtime-neutral orchestration contract and fail-closed sequencing.
- [x] Focused unit tests for core and orchestration.
- [ ] Thin OpenClaw adapter: bind authenticated owner event, corresponding runtime log, existing model API and existing authorized L2 executor.
- [ ] Native validation through Hermes on the VPS (no GitHub Actions).
- [ ] End-to-end validation in the target runtime.

## Out of scope

Full session history, multiple model calls, classification/review chains, proposal storage, approval lifecycle, hashes/version registry, new orchestration, L0/L1/code mutation, and a duplicate L2 file writer.

## Acceptance

A marked owner message and its corresponding log produce one bounded L2 instruction through exactly one model call. The host's existing authorized executor performs the write with its established authorization, backup, verification and recovery guarantees. Unmarked messages, unauthenticated messages, unavailable logs and invalid model output cause no write.

Runtime integration is not considered complete until verified in the actual target runtime.
