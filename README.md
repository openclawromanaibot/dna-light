# DNA Light

Investigates incidents the owner reports about the agent and routes each one to the right remedy: a new L2 skill rule through the existing authorized DNA lifecycle of the `dna-evolution-review` plugin, or infrastructure enforcement when an existing instruction was ignored.

## Flow

**Detect → investigate → route → act → report.**

1. **Detect.** A direct owner message with an incident marker (`incident`, `инцидент` and common misspellings such as `incedent`, `инцендент`). The owner is checked against `commands.ownerAllowFrom`, the direct conversation and the bound agent session. Processing starts after the agent's turn ends, so the agent's handling of the report is part of the evidence.
2. **Preflight.** The bridge rechecks the live DNA host configuration: the `dna-evolution-review` plugin and identity binding, the owner opt-in `ownerIncidentAdvisory`, the standing `autoHandoffPolicy`, a granted skill and the proposal store. If anything is missing, nothing else runs.
3. **Investigate.** The investigator is OpenCode, started once per incident and charged once to the DNA daily budget. It reads files only: `read`, `glob` and `list`.
   - Denied: shell, grep, edits, web and sub-agents. A shell allowlist cannot stay read-only, because redirection writes files. Grep would bypass the per-file read denies.
   - Credential files are unreadable.
   - Its evidence: the owner message, the turn before it and the agent's handling, a host snapshot (time, last boot, live processes with start times and command lines), the gateway log path, the agent workspace and its instructions.

   It returns one verdict with a summary, the cause and up to 8 verified facts:

   | Verdict | Meaning | Next step |
   |---|---|---|
   | `missing-rule` | No instruction covers it | The proposed rule is validated like any L2 rule (granted skill, policy boundary, recurrence) and handed to the DNA lifecycle |
   | `rule-violated` | An existing instruction required the right behaviour | An enforcement plan is offered to the owner |
   | `defect` | Bug in code, configuration or infrastructure | Reported only |
   | `unclear` | Evidence does not establish the cause | Reported only |

   A `rule-violated` verdict must quote the instruction verbatim from a file in the agent workspace. If the quote is not found, the verdict becomes `unclear`.
4. **New rule (at least two incidents).** A first incident is only recorded in `state/dna-light/incidents.json`. When the same problem recurs:
   - DNA Light builds a pinned v2 request for the two incidents, with the rule appended under `## Incident rules` in the granted skill.
   - The host's `createPinnedProposalV2` runs a semantic review against the pinned L0/L1/L2 corpus and binds an independent `dna-reviewer` to the exact skill bytes.
   - `autoAcceptReviewedL2SkillProposal` accepts it under the standing grant, and the host's existing executor writes it under the DNA lock, keeping a backup.

   DNA Light never writes a skill itself.
5. **Infrastructure enforcement (from the first verified violation, after owner confirmation).** The owner gets the quote and `/dnaenforce <id>`; plans expire after 7 days.
   - The command runs only for the owner. It starts OpenCode with `--auto` on the host, one plan at a time, 30 minutes at most.
   - Its task: implement a guardrail that blocks or catches the violation without relying on the agent reading instructions, for example OpenClaw tool policy, a plugin hook, file permissions or a git hook. It backs up every file it changes to `~/.openclaw/backups/dna-enforcement/<id>/`, verifies the result and reports the changes, verification and rollback.
   - It may not edit the agent's instructions or the DNA plugins.
6. **Report.** Every outcome, and every enforcement result, reaches the owner's chat through the documented session-notice API: `captureSessionGeneration` followed by `postSessionNotice` with `deliver: {}`. A notice costs no model call and never changes the outcome. A failed delivery is logged as `dna-light incident notice: {...}`.

## Duplicates and failures

- Each source message is analyzed once. Incidents that went into a proposal never regroup.
- A transient lifecycle failure (model unavailable, revoked authorization) leaves the incidents open for the next recurrence. A review refusal settles them.
- Every run logs one line: `ok`, `stage`, `reason`, `status`, `incidentId`, `proposalId`. Rule text is never logged.
- A proposal that the grant does not cover stays in the store as `awaiting-explicit-owner-acceptance`. The owner can accept it with `/dnaproposal-accept`.

## Installation

Add the plugin directory to `plugins.load.paths`, then set:

```json
"dna-light": { "enabled": true, "hooks": { "allowConversationAccess": true }, "config": { "agentId": "main" } }
```

`agentId` is the runtime agent bound in `dna-evolution-review`'s `identityBinding`. The gateway's `OPENCLAW_WORKSPACE` must be the bound workspace.

Optional `config.opencode`:
- `command`: the OpenCode binary; default `%APPDATA%\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe`.
- `investigatorModel` and `model`: OpenCode models for the investigator and the enforcer.
- `investigateTimeoutMs`: default 15 minutes.
- `timeoutMs`: enforcer timeout, default 30 minutes.

`scripts/investigate-once.js <workspace> <message-file> <turn-log-file> <work-dir>` runs the real investigator once outside the gateway.

## Verification against the real host

```
node scripts/verify-host-lifecycle.js <dna-evolution-review plugin dir> <source workspace> <openclaw.json>
```

The script copies the workspace into a temporary directory and runs the full cycle with the host's real lifecycle modules and the pinned L0 snapshot. Only the model and the reviewer agents are simulated. It checks unauthorized senders, record, recurrence leading to activation, redelivery, settled incidents, reviewer rejection, a disabled grant, and the opt-in switched off.

## Limitations

- `dna-evolution-review`'s own owner-marker intake still produces its advisory for the same message. Both share the 10-per-day budget, at 1 per investigation plus about 3 per implemented recurrence.
- The investigator and the enforcer use OpenCode's configured model unless `opencode.investigatorModel` or `opencode.model` is set. A weak model gives weak investigations. Files the investigator reads go to that model's provider; credential files are blocked by name, not by content.
- The host snapshot is taken when the investigation runs, not when the incident happened. Past events come from logs and state files.
- An enforcement run interrupted by a gateway restart stays `running` in `state/dna-light/enforcement.json`.
- Only skills listed in an enabled grant can be changed. Today that is `brief-communication` and `git-branch-workflow`.
- Pending incidents in memory are lost on a gateway restart before the turn ends. Recorded incidents persist for 30 days.
