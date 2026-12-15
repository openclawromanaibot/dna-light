# DNA Light

A minimal incident-to-L2 improvement loop with a portable core and a thin OpenClaw adapter.

## MVP flow

1. Detect an explicit incident marker in an authenticated owner message.
2. Capture only that message and the remaining messages from its current completed turn.
3. Make one model call to generate a concise L2 instruction.
4. Hand the instruction to the existing Skill Workshop tool in a hidden internal session event.
5. Confirm the committed L2 update through OpenClaw's `skill_changed` hook.

## Core contract

The core exposes `runIncident({ event, host })`. The host supplies owner authentication, the corresponding bounded runtime log, model completion, and the authorized L2 executor. The core owns sequencing and fail-closed behavior; it never writes files.

## OpenClaw adapter

The native plugin is declared in `openclaw.plugin.json` and loaded from `openclaw/index.mjs`. Configure `plugins.entries.dna-light.config.agentId` to the agent that owns the incident conversation.

The adapter:
- captures only direct messages from `commands.ownerAllowFrom`;
- correlates the marked message with its own completed `agent_end` turn;
- excludes all earlier conversation messages from the runtime log;
- calls the host model API once for instruction generation;
- delegates the update to the existing `skill_workshop` tool through an internal session event (a separate executor agent turn, not another analysis/review pass);
- reports success only after a matching `skill_changed` event confirms the instruction was committed.

Internal event presentation and idempotency require OpenClaw **2026.12.11 or newer**. The package declares that compatibility floor. The target agent must have the existing `skill_workshop` tool available. If no relevant existing learned skill can be updated, the adapter fails closed and reports no successful activation.

## Boundaries

- L2 only. No writes to L0, L1, source code, permissions, or runtime configuration.
- No full conversation history.
- No duplicate file writer, backup system, or new authorization mechanism.
- No proposal database, version registry, or new orchestrator.
- No GitHub Actions.

## Status

Core, runtime-neutral orchestration, and the OpenClaw plugin adapter are implemented. The full Node test suite passes locally; native VPS validation and live OpenClaw runtime acceptance remain open in [ROADMAP.md](ROADMAP.md).
