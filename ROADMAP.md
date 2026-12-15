# DNA Light roadmap

## Goal

A minimal incident-analysis loop that produces one bounded L2 instruction and applies it only through an existing, owner-authorized executor.

## Stages

- [x] Repository foundation and scope boundaries.
- [x] Marker detection, owner authentication, turn correlation, bounded context.
- [x] One-call analysis: granted skill, rule, recurrence reference; strict validation.
- [x] Activation preflight before the model call; shared provider budget; duplicate suppression.
- [x] Owner decision 2026-12-15: a proposal needs at least two incidents (single incident stays advisory).
- [x] Bridge into the existing lifecycle: `createPinnedProposalV2` (semantic review + independent reviewer) -> `autoAcceptReviewedL2SkillProposal` (standing grant) -> host executor.
- [x] End-to-end verification against the real host lifecycle modules (`scripts/verify-host-lifecycle.js`).
- [ ] Native gateway installation and first live recurrence.

## Validation

See the PR description for the exact revision, commands and results.
