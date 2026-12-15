# DNA Light

Turns incidents reported by the owner into L2 skill rules, through the existing authorized DNA lifecycle of the `dna-evolution-review` plugin.

## Flow

1. **Detect.** A direct owner message with an incident marker (`incident`, `incendent`, `инцидент`, `инцендент`, `инциндент`).
2. **Authenticate.** The owner is checked against `commands.ownerAllowFrom`, the direct conversation, and the bound agent session (the same checks as the host's owner-marker intake).
3. **Preflight.** The bridge rechecks the live host configuration. If anything is missing, the run stops here with no model call and no write:
   - the `dna-evolution-review` plugin and its identity binding;
   - the owner opt-in `ownerIncidentAdvisory`;
   - the standing `autoHandoffPolicy`;
   - an enabled `l2ActivationGrants` entry with an existing skill;
   - the proposal store.
4. **Analyze (one model call).** The model sees the owner message, the turn before it plus the handling of the report, the granted skills, and earlier open incidents. It returns `{skill, instruction, recurrenceOf}`. The call is charged to the DNA lifecycle's shared daily provider budget.
5. **Record.** A first incident is only recorded in `state/dna-light/incidents.json`: id, skill, rule, evidence hash. No message text is stored.
6. **Implement a recurrence (at least two incidents).** When the owner reports the same problem again:
   - DNA Light builds a pinned v2 request for the two incidents, with the rule appended under `## Incident rules` in the granted skill.
   - It runs the host's `createPinnedProposalV2`: full semantic review against the pinned L0/L1/L2 corpus and an independent `dna-reviewer` binding to the exact skill bytes.
   - Then `autoAcceptReviewedL2SkillProposal`: the standing grant accepts the proposal and the host's existing executor writes it under the DNA lock, keeping a backup.

7. **Notify.** The result is posted to the owner's chat through the documented session-notice API (`api.runtime.system.captureSessionGeneration` + `postSessionNotice` with `deliver: {}`). The session generation is captured before the analysis. One notice goes out per processed incident:
   - incident recorded, with the candidate rule;
   - rule added, with the proposal id;
   - rule already present;
   - recurrence not implemented, and whether the pair is settled or stays open;
   - incident not processed, with the reason.

   Redelivered and unauthenticated messages get no notice. The notice costs no model call, adds nothing to the model context (no `systemEvent`), and is retried safely under the key `dna-light:<ref>`. A failed or skipped delivery never changes the incident outcome; it is logged as `dna-light incident notice: {...}`.

DNA Light never writes a skill itself. It does not use `skill_workshop`, shell escapes, or a second writer. A single incident never produces a proposal, as the lifecycle requires (PR #799, owner decision 2026-12-15).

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

## Verification against the real host

```
node scripts/verify-host-lifecycle.js <dna-evolution-review plugin dir> <source workspace> <openclaw.json>
```

The script copies the workspace into a temporary directory and runs the full cycle with the host's real lifecycle modules and the pinned L0 snapshot. Only the model and the reviewer agents are simulated. It checks unauthorized senders, record, recurrence leading to activation, redelivery, settled incidents, reviewer rejection, a disabled grant, and the opt-in switched off.

## Limitations

- `dna-evolution-review`'s own owner-marker intake still produces its advisory for the same message. Both share the 10-calls-per-day budget, at about 1 call per incident plus about 3 per implemented recurrence.
- Only skills listed in an enabled grant can be changed. Today that is `brief-communication` and `git-branch-workflow`.
- Pending incidents in memory are lost on a gateway restart before the turn ends. Recorded incidents persist for 30 days.
