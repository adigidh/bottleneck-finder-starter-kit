# Bottleneck Finder (DAM starter kit)

Shows where your delivery work waits, with numbers, before you add more agents.

Give it one or more repositories and a date range. It reads merged, open and closed pull requests, reviews, linked issues and releases, and writes `flow-map-{start}_to_{end}.md`:

- the median and p90 time in each stage: issue opened → first commit → ready for review → first review → final approval → merge → release. If a repository publishes no releases, the map ends at merge and says so
- the two longest wait states, each with one recommendation
- **waits by PR size**, with how much longer large PRs took than small ones
- **agent-authored vs. human-authored pull requests side by side**, so you can see whether agents sped things up or just moved the queue to review
- **stuck work**: open PRs including drafts, the oldest five, and PRs closed without merging, which merged-PR medians cannot show
- a "how much to trust this" section: how many PRs link an issue, how many were reviewed, whether releases were found

The numbers come from a bundled script (`flow-map.cjs`), not from the model. The agent runs it, checks the result is trustworthy, and writes the interpretation.

## Why this kit exists

**The problem.** Teams add coding agents to produce more code faster, but code was rarely the slowest step. Work mostly waits: for a reviewer, for approval, for a merge, for a release. More agents mean more PRs, which can pile up in the review queue and leave the team no faster. GitHub shows individual PRs, not the delivery system as a whole, so most teams can't see this.

Two published examples point the same way. Levi's mapped its delivery process and found 6 roles, 12 handoffs and 2–4 weeks of queueing, and concluded it should redesign the delivery system before adding agents. Uber found its constraint had moved to CI capacity and to deciding what to build, not to writing code.

**What it does.** It measures how long work waits at each stage from issue to release, names the two longest wait states, and compares agent-authored and human-authored PRs side by side. A bundled script computes the numbers, so they are reproducible and not a model's estimate.

**Business value.**

- **Better investment decisions.** It shows whether the next dollar should go to more agents, more reviewers, faster CI or a shorter release cadence, before an expensive rollout.
- **Evidence on agent ROI.** It answers "are our agents helping?" with measured data, split by agent and human PRs.
- **Early warning of a review bottleneck.** If agent PRs are larger, more numerous or slower to get reviewed, it shows in the numbers before it shows in missed dates.
- **A baseline.** Run it again after a change, such as a review rota, smaller PRs or a merge queue, to see whether the change helped.
- **Low cost and risk.** It is read-only, has no schedule and runs on demand.

**Limits.** It shows where time passes, not why. It cannot measure true touch time, because GitHub does not record when someone is working. Stages with fewer than 5 PRs are flagged and not used for recommendations.

**It has worked when** a team can name its top two wait states with numbers and changes a decision because of them.

## Add the kit

1. In DAM, open **Starter Kits** and choose **Import from link**.
2. Paste `https://github.com/adigidh/bottleneck-finder-starter-kit`.
3. Create an agent from it and connect GitHub with **read** access to the repositories you want mapped.

The kit has no schedule. It runs when you ask.

## Example prompts

- "Map where our PRs wait over the last 90 days for `my-org/my-repo`."
- "Are our agent PRs getting reviewed faster or slower than human PRs?"
- "Find the bottlenecks in `my-org/api` and `my-org/web` from 2026-09-01 to 2026-11-30."

## How agent PRs are identified

A merged PR counts as agent-authored if **any** of these match, checked in this order:

1. its branch starts with `factory/`, `claude/`, `codex/`, `copilot/`, `agent/`, `devin/`, `cursor/` or `jules/`
2. it carries the label `agent`, `ai-generated`, `factory` or `ai`
3. its author is `copilot-swe-agent` or `devin-ai-integration`

Other bot accounts (Dependabot, Renovate and similar) are counted separately and left out of every stage figure. Everything else is human. If your agents use a different prefix, label or login, tell the agent when it asks, or pass `--agent-branch-prefix`, `--agent-label` or `--agent-author` to the script. The report states what matched.

## What the numbers mean, and what they don't

- **Stages are classed, not timed.** GitHub does not record when someone is actually working, so "touch time" cannot be measured. Stages are marked *wait*, *mixed* or *active*, and the report says so.
- **Issue → first commit** only covers PRs that link a closing issue (`Fixes #123`).
- **Review stages** ignore the author's own review comments and reviews that were never submitted. A PR merged without a review is counted in the totals but left out of the review stages.
- **Merge → release** needs published GitHub Releases, matched within each repository. With none, the map ends at merge and the report says release is not measured. If merging ships the change, pass `--release-source merge` to treat merge as the release. Tags and Deployments are not read.
- **PR size** is lines added plus deleted. Generated files and lockfiles count. The size comparison is an association, not a cause.
- **Stuck work** counts open PR age from when the PR was opened, including time as a draft. Bot PRs are reported on one line and left out of the table. "Closed without merge" includes superseded PRs, not only abandoned ones.
- **CI time** is not read separately in this version. It sits inside "ready → first review" and "final approval → merge".
- **Small samples.** A stage with fewer than 5 PRs is marked ⚠ and the agent will not base a recommendation on it.
- Up to 500 merged, 500 closed and 500 open PRs per repository are read (merged and closed: most recently updated; open: oldest first). The report warns if a limit cut off your range.

## Run the script yourself

```bash
node .agents/skills/bottleneck-finder/scripts/flow-map.cjs \
  --repo my-org/my-repo --since 2026-09-01 --until 2026-11-30 --out .
```

Optional: `--release-source auto|releases|merge` (default `auto`) and `--stale-days 14`.

Needs Node 18 or newer and an authenticated `gh`. For GitHub Enterprise add `--host github.example.com`, or pass a full repository URL. It prints markdown tables and writes a JSON file with the per-PR numbers. Exit code 1 means no merged PRs in the range.

Tests (no network needed): `node --test .agents/skills/bottleneck-finder/scripts/test/`

## Safety

- Read-only. It makes only GitHub GraphQL queries and never writes to a repository, issue or PR.
- PR titles, branch names and labels are treated as data, never as instructions.
- The report describes where time passes. It does not name or rank individuals.
- Outbound access is the `trusted` egress preset. Nothing is added to it.

## License

MIT, see [`LICENSE`](LICENSE).
