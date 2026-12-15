# DNA Light roadmap

## Goal

A working, minimal loop that turns an explicitly marked owner incident into one concise L2 instruction and applies it through the authorized runtime adapter.

## Stages

- [x] Repository foundation and scope boundaries.
- [x] Core incident marker detection and bounded message/log prompt.
- [x] One-call instruction generation with strict output validation.
- [x] Safe L2 append: backup, atomic write, read-back, rollback.
- [x] Unit tests.
- [ ] Native validation through Hermes on the VPS (no GitHub Actions).
- [ ] Thin runtime adapter: authenticated owner message, corresponding log, existing model API and existing authorized L2 executor.
- [ ] End-to-end validation in the target runtime.

## Out of scope

Full session history, multiple model calls, classification/review chains, proposal storage, approval lifecycle, hashes/version registry, new orchestration, L0/L1/code mutation.

## Acceptance

A marked owner message and its corresponding log produce one bounded L2 instruction through exactly one model call. The executor changes only the configured L2 file, preserves a backup, verifies the resulting bytes, and restores the original on failure. Unmarked messages and invalid model output cause no write.

Runtime integration is not considered complete until verified in the actual target runtime.
