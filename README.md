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

The adapter captures owner messages using `commands.ownerAllowFrom`, correlates the marker with the matching completed turn, and calls the existing host model API once. Because it reads the completed turn, enable conversation access for this trusted plugin with `plugins.entries.dna-light.hooks.allowConversationAccess: true`.

**L2 activation is deliberately disabled.** The installed OpenClaw 2026.11.3 contract verified in the source project shows that direct `skill_workshop` mutations bypass DNA owner/review authorization. Its Gateway has no proposal-bound candidate-write API. The `skill_changed` hook fires after mutation and cannot authorize it. DNA Light therefore refuses activation rather than using an unsafe path.

The existing DNA L2 activation lifecycle requires an independently reviewed, exact-pinned proposal and explicit owner authorization. A supported bridge from this minimal core into that lifecycle has not been verified. No shell/process escape, direct Workshop write, or duplicate writer is introduced.

## Boundaries

- L2 only; no L0/L1, source-code, permission, or runtime-configuration changes.
- No full conversation history.
- No direct Skill Workshop mutation.
- No proposal database, version registry, duplicate writer, or new orchestrator.
- No GitHub Actions.

## Status

Core analysis and event capture are implemented. Automated L2 activation remains blocked until a supported owner-gated mutation bridge is available. See [ROADMAP.md](ROADMAP.md).
