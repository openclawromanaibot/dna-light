# DNA Light

A minimal incident-analysis core with a thin OpenClaw event adapter.

## Flow

1. Detect an explicit incident marker in a direct owner message.
2. Capture only that message and subsequent messages from its completed turn.
3. Make one model call to generate a bounded L2 instruction.
4. Pass the instruction to the host's authorized L2 executor.

## Core contract

The core exposes `runIncident({ event, host })`. The host supplies owner authentication, the corresponding bounded runtime log, model completion, and an authorized L2 executor. The core never reads or writes files.

## OpenClaw adapter status

The adapter captures owner messages using `commands.ownerAllowFrom`, with the same direct-conversation and bound-agent checks as the host's own owner-marker intake. It correlates the marker with its completed turn and passes as context only the turn immediately before the marker plus the agent's handling of the report. Each source message is processed at most once. Because it reads the completed turn, enable conversation access for this trusted plugin with `plugins.entries.dna-light.hooks.allowConversationAccess: true`.

**L2 activation is not available, and the run stops before the model call.** The host preflight refuses with `owner-gated-l2-mutation-bridge-unavailable`, so no model budget is spent on an instruction that could not be applied.

The existing authorized DNA lifecycle (`dna-evolution-review` in `job-search-automation`) was re-verified on 2026-12-15 against `dev` 010140d, the deployed dist `v0.6.2-dna-evolution-review-cb0d83e5`, and OpenClaw 2026.12.8:

- Automatic implementation runs only through `autoAcceptReviewedL2SkillProposal`. It needs a persisted proposal and a full semantic corpus review, an independent reviewer binding to the exact skill bytes, and an enabled owner `l2ActivationGrants` entry for that skill. The existing atomic executor then writes under the DNA lock.
- Proposals are created only by `createPinnedProposalV2`. Its draft step (`buildProposalPrompt`) requires **at least two incidents**.
- One owner-marked incident is deliberately **advisory only**: "strictly advisory and never an automatic binding" (PR #799, 2026-12-10). The owner's model-processing consent of 2026-12-10 also excludes acceptance, binding and activation.

So the existing lifecycle has no authorized path, automatic or manual, from a single owner incident to an L2 change. Feeding a DNA Light instruction into it would mean inventing a second incident or writing proposal and review records outside the generator. Both would bypass the lifecycle's gates, so DNA Light does neither.

### Required owner decision

Allow one owner-authenticated, owner-marked incident to produce a reviewed L2 skill proposal, while every other gate stays as it is: full semantic review, an independent `dna-reviewer` binding, an enabled standing `l2ActivationGrants` entry, the existing executor, and the shared 10-calls-per-day provider budget.

If approved, the change is small. `dna-evolution-review` admits a single owner incident to proposal generation. DNA Light's `preflightL2`/`applyL2` then hand the instruction and target skill to that path instead of refusing. That host change lives in `job-search-automation`, so it needs a pull request there, a merge by another merger, and a deploy.

## Boundaries

- L2 only; no L0/L1, source-code, permission, or runtime-configuration changes.
- No full conversation history.
- No direct Skill Workshop mutation.
- No proposal database, version registry, duplicate writer, or new orchestrator.
- No GitHub Actions.

## Status

Implemented and tested: detection, owner authentication, turn correlation, bounded context, one-call instruction generation, validation, duplicate suppression, and a fail-closed activation preflight. Automated L2 activation is blocked by the owner decision above. See [ROADMAP.md](ROADMAP.md).
