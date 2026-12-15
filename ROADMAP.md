# DNA Light roadmap

## Goal

A minimal incident-analysis loop that produces one bounded L2 instruction and applies it only through an existing, owner-authorized executor.

## Stages

- [x] Repository foundation and scope boundaries.
- [x] Core incident marker detection and bounded message/log prompt.
- [x] One-call instruction generation with strict output validation.
- [x] Runtime-neutral orchestration contract and fail-closed sequencing.
- [x] OpenClaw owner-message and current-turn event adapter.
- [x] Focused tests for marker gating, owner allowlist, bounded context and fail-closed activation.
- [ ] Supported bridge from DNA Light into the existing independently reviewed and owner-authorized L2 activation lifecycle.
- [ ] Native VPS validation through Hermes (no GitHub Actions).
- [ ] Live OpenClaw end-to-end validation after the authorized activation bridge exists.

## Confirmed activation blocker

The installed OpenClaw 2026.11.3 contract was inspected and tested in an isolated synthetic profile in the existing project work. Direct agent-side `skill_workshop` mutation bypasses DNA review and owner authorization. The Gateway exposes no proposal-bound candidate-write operation. The post-write `skill_changed` hook is an observer, not a pre-commit gate. The existing DNA L2 executor requires an independently reviewed, exact-pinned proposal plus explicit owner activation.

DNA Light therefore fails closed at activation. Do not add direct Workshop writes, shell/process escape, or another writer to work around this gap.

## Validation snapshot

At code/test HEAD `03ea9663dccb5280969b859a3ff2b205215e7bbc`:
- Node 22.16.0 isolated local harness: focused adapter tests 2/2 passed (`node --test tests/openclaw-adapter.test.js`). The harness was reconstructed from the current core/adapter/test contract; this is not a full repository checkout run.
- `node --check` passed for the adapter and ESM plugin entrypoint.
- Full repository suite and native OpenClaw runtime validation: NOT RUN.

## Acceptance

A marked direct owner message and only its corresponding completed-turn messages produce one bounded L2 instruction through exactly one analysis model call. Activation remains unsuccessful unless a supported host bridge rechecks the existing DNA review, owner authorization, target identity and base digest under the native mutation lock. Unsupported runtime, stale pins, unavailable authorization or absent bridge must cause zero writes.
