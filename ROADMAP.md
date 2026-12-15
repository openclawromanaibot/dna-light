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
- [x] Activation preflight before the model call, preceding-turn context, per-message duplicate suppression.
- [ ] Owner decision: may one owner-marked incident produce a reviewed L2 skill proposal? (See "Confirmed activation blocker".)
- [ ] Host change in `job-search-automation` admitting that incident to the existing proposal lifecycle (after the decision).
- [ ] Supported bridge from DNA Light into the existing independently reviewed and owner-authorized L2 activation lifecycle.
- [ ] Native VPS validation through Hermes (no GitHub Actions).
- [ ] Live OpenClaw end-to-end validation after the authorized activation bridge exists.

## Confirmed activation blocker

Re-verified 2026-12-15 against `job-search-automation` `dev` 010140d, the deployed dist `v0.6.2-dna-evolution-review-cb0d83e5`, and OpenClaw 2026.12.8.

- The only authorized automatic writer is `autoAcceptReviewedL2SkillProposal`. It requires a persisted proposal and a full semantic corpus review, an independent reviewer binding to the exact skill bytes, and an enabled `l2ActivationGrants` entry. A live grant exists: `l2-main-1`, covering `brief-communication` and `git-branch-workflow` for `claw`.
- Proposals come only from `createPinnedProposalV2`. Its draft prompt requires at least two incidents.
- A single owner-marked incident is advisory only, by design (PR #799). The owner's model consent of 2026-12-10 excludes acceptance, binding and activation.
- There is therefore no authorized path from one owner incident to an L2 change. Faking a second incident, or writing proposal and review records outside the generator, would bypass the lifecycle. Direct `skill_workshop` writes, shell escapes, and a second writer remain excluded.

Smallest unblocking step: an owner decision to admit one owner-authenticated, marked incident to the reviewed L2 proposal path with every other gate unchanged, followed by that change to `dna-evolution-review` (cross-reviewed and merged by another merger, then deployed). DNA Light then replaces its refusing `preflightL2`/`applyL2` with the hand-over.

## Validation snapshot

At the PR head that carries this section, on Node 24.22.2 (the host's Node), in a full checkout:
- `npm test`: 21/21 passed.
- `node --check` and an ESM import of `openclaw/index.mjs` passed.
- Native OpenClaw runtime validation: NOT RUN. The plugin is not installed, and installing it would add an observer that can only refuse.

## Acceptance

A marked direct owner message and only its corresponding completed-turn messages produce one bounded L2 instruction through exactly one analysis model call. Activation remains unsuccessful unless a supported host bridge rechecks the existing DNA review, owner authorization, target identity and base digest under the native mutation lock. Unsupported runtime, stale pins, unavailable authorization or absent bridge must cause zero writes.
