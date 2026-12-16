# DNA Light

Investigates incidents the owner reports about the agent and moves each one to a concrete preventive action: a new L2 skill rule through the existing authorized DNA lifecycle of the `dna-evolution-review` plugin, an infrastructure guardrail when an existing instruction was ignored, or a fix when the cause is a defect.

## Flow

**Detect → investigate → route → act → report.**

1. **Detect.** A direct owner message with an incident marker (`incident`, `инцидент` and common misspellings such as `incedent`, `инцендент`). The owner is checked against `commands.ownerAllowFrom`, the direct conversation and the bound agent session. Processing starts after the agent's turn ends, so the agent's handling of the report is part of the evidence.
2. **Preflight.** The bridge rechecks the live DNA host configuration: the `dna-evolution-review` plugin and identity binding, the standing `autoHandoffPolicy` (whose daily provider budget DNA Light shares), a granted skill and the proposal store. If anything is missing, nothing else runs.
3. **Investigate.** The investigator is OpenCode, started once per incident and charged once to the DNA daily budget. It reads files only: `read`, `glob` and `list`.
   - Denied: shell, grep, edits, web and sub-agents. A shell allowlist cannot stay read-only, because redirection writes files. Grep would bypass the per-file read denies.
   - Credential files are unreadable.
   - Its evidence: the owner message, the turn before it and the agent's handling, a host snapshot (time, last boot, live processes with start times and command lines), the gateway log path, the agent workspace and its instructions.

   It returns one verdict with a summary, the cause and up to 8 verified facts, plus two Russian lines for the owner: a plain explanation (`owner`) and the one action that prevents a recurrence (`action`):

   | Verdict | Meaning | Next step |
   |---|---|---|
   | `missing-rule` | No instruction covers it | The proposed rule is validated like any L2 rule (granted skill, policy boundary, recurrence) and handed to the DNA lifecycle |
   | `rule-violated` | An existing instruction required the right behaviour | An enforcement plan is offered to the owner |
   | `defect` | Bug in code, configuration or infrastructure | A fix plan is offered to the owner |
   | `unclear` | Evidence does not establish the cause | Reported only |

   A `rule-violated` verdict must quote the instruction verbatim from a file in the agent workspace. If the quote is not found, the verdict becomes `unclear`.
4. **New rule (at least two incidents).** A first incident is only recorded in `state/dna-light/incidents.json`. When the same problem recurs:
   - DNA Light builds a pinned v2 request for the two incidents, with the rule appended under `## Incident rules` in the granted skill.
   - The host's `createPinnedProposalV2` runs a semantic review against the pinned L0/L1/L2 corpus and binds an independent `dna-reviewer` to the exact skill bytes.
   - `autoAcceptReviewedL2SkillProposal` accepts it under the standing grant, and the host's existing executor writes it under the DNA lock, keeping a backup.

   DNA Light never writes a skill itself.
5. **Action (from the first incident, after owner confirmation).** For `rule-violated` and `defect` the owner gets the proposed action and `/dnafix <id>`; plans expire after 7 days.
   - The command runs only for the owner. It starts OpenCode with `--auto` on the host, one plan at a time, 30 minutes at most. Every file it changes outside git is first copied to `~/.openclaw/backups/dna-actions/<id>/`; it verifies the result and reports a Russian summary, changes, verification and rollback.
   - `enforce` (violation): a guardrail that blocks or catches the violation without relying on the agent reading instructions, for example OpenClaw tool policy, a plugin hook, file permissions or a git hook. No git commits.
   - `fix` (defect): it first verifies the cause on the live host (it can run commands), then applies the smallest fix. Host configuration is changed in place with a backup; code in a git repository is changed only on a new branch, tested, pushed and opened as a pull request, never merged.
   - It may not edit the agent's instructions or the DNA plugins.
6. **Report.** Every outcome, and every action result, reaches the owner's chat as a short Russian message with emoji: the verdict, one plain explanation and the next step. Details stay in `state/dna-light/` and the gateway log. Delivery goes through the documented session-notice API: `captureSessionGeneration` followed by `postSessionNotice` with `deliver: {}`. A notice costs no model call and never changes the outcome. A failed delivery is logged as `dna-light incident notice: {...}`.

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
- `investigatorModel` and `model`: OpenCode models for the investigator and for `/dnafix` runs.
- `investigateTimeoutMs`: default 15 minutes.
- `timeoutMs`: `/dnafix` timeout, default 30 minutes.

`scripts/investigate-once.js <workspace> <message-file> <turn-log-file> <work-dir>` runs the real investigator once outside the gateway.

## Verification against the real host

```
node scripts/verify-host-lifecycle.js <dna-evolution-review plugin dir> <source workspace> <openclaw.json>
```

The script copies the workspace into a temporary directory and runs the full cycle with the host's real lifecycle modules and the pinned L0 snapshot. Only the model and the reviewer agents are simulated. It checks unauthorized senders, record, recurrence leading to activation, redelivery, settled incidents, reviewer rejection, a disabled grant, the host's advisory switched off (DNA Light still runs and still spends the shared budget), and the standing policy switched off.

## Limitations

- DNA Light does not need `dna-evolution-review`'s `ownerIncidentAdvisory`; switch it off so that one marker gets one answer. The host's owner-marker capture into its incident archive has no config switch and still runs. The shared 10-per-day budget costs 1 per investigation plus about 3 per implemented recurrence.
- The investigator and `/dnafix` use OpenCode's configured model unless `opencode.investigatorModel` or `opencode.model` is set. A weak model gives weak investigations. Files the investigator reads go to that model's provider; credential files are blocked by name, not by content.
- The host snapshot is taken when the investigation runs, not when the incident happened. Past events come from logs and state files.
- A `/dnafix` run interrupted by a gateway restart stays `running` in `state/dna-light/actions.json`.
- The investigator sees only the agent workspace, the gateway log and paths named in the evidence; a `fix` run re-checks the cause on the live host before changing anything.
- Only skills listed in an enabled grant can be changed. Today that is `brief-communication` and `git-branch-workflow`.
- Pending incidents in memory are lost on a gateway restart before the turn ends. Recorded incidents persist for 30 days.
