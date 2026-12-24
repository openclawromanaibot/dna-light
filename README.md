# DNA Light

Investigates incidents the owner reports about the agent and moves each one to a concrete preventive action: a new L2 skill rule through the existing authorized DNA lifecycle of the `dna-evolution-review` plugin, an infrastructure guardrail when an existing instruction was ignored, or a fix when the cause is a defect.

## Flow

**Detect → investigate → route → act → report.**

1. **Detect.** A direct owner message with an incident marker (`incident`, `инцидент` and common misspellings such as `incedent`, `инцендент`). The marker must be the first word of a line; links before it are skipped (`https://… - инцидент - …`). The owner is checked against `commands.ownerAllowFrom`, the direct conversation and the bound agent session. Processing starts after the agent's turn ends, so the agent's handling of the report is part of the evidence.
   If an owner message contains a marker but no investigation starts, DNA Light says so in the owner's chat: at once when the marker is not the first word of a line (the host's incident archive records such messages anyway), after 10 minutes when no completed agent turn with the message was seen (a turn that completes later still starts the investigation), or when the completed turn has no context. The log line is `dna-light incident not started`.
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
5. **Remedy (from the first incident, automatic).** For `rule-violated` (kind `enforce`) and `defect` (kind `fix`), DNA Light runs OpenCode with the skill `dna-remediation` (`opencode-skills/dna-remediation/SKILL.md`, installed to `~/.config/opencode/skills/`).
   - **Plan phase** (read-only, like the investigator): research, root cause, the smallest durable remedy, a plan of at most 5 steps with check and rollback, written in plain Russian.
   - The owner gets one message: the verdict, the essence and the plan, with **✅ Одобрить** and **❌ Отклонить** buttons (Telegram callbacks `dnalight:ok|no:<id>`, claimed by the plugin's interactive handler, so the agent never sees them). Only the owner in a direct chat can decide.
   - **Second opinion** (when `config.reviewer` is set). Before the owner sees a plan, Claude Code reviews it and the message shows its advice: 🟢 approve, 🔴 reject, 🟡 could not confirm, ⚪ not reviewed. A failed review never blocks a plan.
     - The planner can only read files, so it can guess a cause. The reviewer also gets what the running system reports, collected by the plugin with fixed read-only commands: processes with start times, listening ports, `openclaw hooks list`, `openclaw plugins list`, `gh pr view` for linked PRs.
     - Claude runs in restricted mode with `Read` and `Glob` only, confined to the agent workspace, `~/.openclaw` and `reviewer.dirs`. No shell, search, edits, web, MCP servers or user settings. Credential, session and browser-login files are denied by name.
     - An approval without a verified fact is shown as "could not confirm".
     - After a rejection the owner can answer «согласен» to pass the reviewer's objections to the planner.
   - **Claude decides** (when `config.reviewer.decide` is `true`; otherwise it only advises):
     - approved and not risky: the plan is applied without asking; the owner gets one message when it starts and one with the result;
     - rejected: the objections go back to the planner, at most three plans in all;
     - the owner is asked when the plan is risky, Claude is unsure or did not answer, the third plan is rejected, another change is running, or the owner already rejected a plan of this incident.
     - Risky: deletes data or overwrites it without a backup, changes credentials or access, sends or submits something, spends money, weakens a safety check, changes DNA itself, or cannot be undone. Only an explicit "not risky" counts. The apply run is told to stop if it meets such a step.
   - **Reject**: DNA Light asks what is wrong and what to do next. The owner's next direct message (within 30 minutes) is claimed by `before_dispatch`, so the agent never sees it, and becomes feedback for a new plan. «отмена» closes the incident; after 3 rejected plans it closes itself.
   - **Approve**: the apply phase runs OpenCode with `--auto` on the host, one at a time, 30 minutes at most. It verifies the cause first, backs up every host file it changes to `~/.openclaw/backups/dna-actions/<id>/`, applies only the approved steps, checks both that the failure is gone and that normal work passes, and restores the backups if either check fails. Code in a git repository changes only through a new branch and a pull request, never merged.
   - Every applied remedy is listed in `state/dna-light/guardrails.json`: what it protects, the changes, the PR, the rollback, the approved plan and a review date a week later. Status: `active` (in effect), `pending` (for example its PR is not merged or deployed yet), `lost`, `removed`, `withdrawn`.
   - Neither phase may edit the agent's instructions or the DNA plugins.
6. **Daily check (from 10:00, once a day).** A host-scheduled service (`registerService` with the host scheduler, ticking hourly) checks every `active` and `pending` remedy, at most 5 a day. It first marks runs left `running` by a gateway restart as `failed`.
   - The plugin itself collects what the running system reports, with fixed read-only commands and no shell: `openclaw hooks list`, `openclaw plugins list`, `gh pr view <pr> --json state,mergedAt,closedAt,headRefName`.
   - OpenCode, read-only, runs the skill's **verify phase** on that report, the gateway log and live files, and answers `fixed`, `pending`, `lost` or `dropped`.
   - The owner hears only changes, each with a short backstory (what was wrong and when, what was done, what is seen now, what the buttons do): «✅ заработало» when a pending remedy takes effect (its PR merged and deployed); «⚠️ перестало действовать» (only when a second, independent check also says that it is not in effect; without a recorded change there is nothing to return, so only **🗑 Забыть** is offered) with **🔁 Вернуть** (apply the approved plan again) and **🗑 Забыть**; «🗑 PR закрыт без слияния».
   - **Review after a week**: a working remedy gets **✅ Оставить** (no more reviews; the daily check continues) and **↩️ Откатить**. A remedy still pending gets **⏳ Ждать** (another week) and **🗑 Отменить**. Undo runs the skill's **rollback phase** with `--auto`: backups restored, an open PR closed with its branch, never a push to a default branch. Undo and redo share the one-at-a-time lock with Approve.
7. **Weekly cleanup** (deterministic, no model), with one «🧹» message when anything was removed:
   - registry entries `removed` or `withdrawn` more than a week ago;
   - backups in `~/.openclaw/backups/dna-actions/` whose remedy is no longer `active`, `pending` or `lost`;
   - OpenCode work folders (tasks, outputs, clones) under `state/dna-light/opencode/` older than a week;
   - older `dna-light` builds in `~/.openclaw/dist/` except the running one and the newest other one;
   - `openclaw.json.before-dna-light-*` config copies except the newest three;

   Links and junctions inside removed folders are unlinked, never followed.
8. **Report.** Every outcome, plan and remedy result reaches the owner's chat as a short Russian message with emoji: the verdict, one plain explanation and the next step. Details stay in `state/dna-light/` and the gateway log. Delivery goes through the documented session-notice API: `captureSessionGeneration` followed by `postSessionNotice` with `deliver: {}`. A notice costs no model call and never changes the outcome. A failed delivery is logged as `dna-light incident notice: {...}`.

## Duplicates and failures

- Each source message is analyzed once. Incidents that went into a proposal never regroup.
- A transient lifecycle failure (model unavailable, revoked authorization) leaves the incidents open for the next recurrence. A review refusal settles them.
- Every run logs one line: `ok`, `stage`, `reason`, `status`, `incidentId`, `proposalId`. Rule text is never logged.
- A proposal that the grant does not cover stays in the store as `awaiting-explicit-owner-acceptance`. The owner can accept it with `/dnaproposal-accept`.

## Installation

Add the plugin directory to `plugins.load.paths`, copy `opencode-skills/dna-remediation` to `~/.config/opencode/skills/`, then set:

```json
"dna-light": { "enabled": true, "hooks": { "allowConversationAccess": true }, "config": { "agentId": "main" } }
```

`agentId` is the runtime agent bound in `dna-evolution-review`'s `identityBinding`. The gateway's `OPENCLAW_WORKSPACE` must be the bound workspace.

Optional `config.opencode`:
- `command`: the OpenCode binary; default `%APPDATA%\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe`.
- `investigatorModel` and `model`: OpenCode models for the investigator and for the remedy plan and apply runs.
- `investigateTimeoutMs`: default 15 minutes.
- `planTimeoutMs`: plan phase timeout, default 15 minutes.
- `timeoutMs`: apply phase timeout, default 30 minutes.

Optional `config.reviewer` (absent: no review; `{}` turns it on with defaults):
- `decide`: `true` lets Claude approve safe plans and reject wrong ones itself; default `false`, advice only.
- `enabled`: `false` switches it off without removing the section.
- `command`: the Claude Code binary; default `%APPDATA%\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`. It uses the Claude login of the gateway's Windows user and that subscription's limit; API keys in the gateway environment are not passed on.
- `model`: Claude model; default is the CLI's own.
- `timeoutMs`: default 10 minutes.
- `dirs`: extra folders the reviewer may read, for example the folder of a pipeline the agent runs.

`scripts/review-once.js <actions.json> <plan id> <revision|current> <work dir> [dir...]` runs the real reviewer once on a stored plan outside the gateway.

`scripts/investigate-once.js <workspace> <message-file> <turn-log-file> <work-dir>` runs the real investigator once outside the gateway.

## Verification against the real host

```
node scripts/verify-host-lifecycle.js <dna-evolution-review plugin dir> <source workspace> <openclaw.json>
```

The script copies the workspace into a temporary directory and runs the full cycle with the host's real lifecycle modules and the pinned L0 snapshot. Only the model and the reviewer agents are simulated. It checks unauthorized senders, record, recurrence leading to activation, redelivery, settled incidents, reviewer rejection, a disabled grant, the host's advisory switched off (DNA Light still runs and still spends the shared budget), and the standing policy switched off.

## Limitations

- DNA Light does not need `dna-evolution-review`'s `ownerIncidentAdvisory`; switch it off so that one marker gets one answer. The host's owner-marker capture into its incident archive has no config switch and still runs. The shared 10-per-day budget costs 1 per investigation plus about 3 per implemented recurrence.
- The investigator and the remedy runs use OpenCode's configured model unless `opencode.investigatorModel` or `opencode.model` is set. A weak model gives weak investigations. Files the investigator reads go to that model's provider; credential files are blocked by name, not by content.
- Files the plan reviewer reads, and the process list, go to Anthropic. Credentials are blocked by file name, not by content, so keep `reviewer.dirs` narrow.
- With `reviewer.decide`, whether a plan is risky is Claude's judgement, not a technical barrier: the apply phase runs with the same rights as after the owner's approval.
- The host snapshot is taken when the investigation runs, not when the incident happened. Past events come from logs and state files.
- A remedy run interrupted by a gateway restart stays `planning` or `running` in `state/dna-light/actions.json` until the daily check marks a stale `running` run `failed`.
- The daily check sees what the fixed probes, the gateway log and the files show; a remedy whose effect is visible only by repeating the failure is judged from the log.
- The investigator sees only the agent workspace, the gateway log and paths named in the evidence; the apply phase re-checks the cause on the live host before changing anything.
- Only skills listed in an enabled grant can be changed. Today that is `brief-communication` and `git-branch-workflow`.
- Pending incidents in memory are lost on a gateway restart before the turn ends. Recorded incidents persist for 30 days.
