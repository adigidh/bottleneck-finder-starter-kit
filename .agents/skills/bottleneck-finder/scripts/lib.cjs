'use strict';
// Pure functions: no network, no filesystem. Everything the report's numbers come from.

const STAGES = [
  { id: 'issue_to_first_commit', label: 'Issue opened → first commit', kind: 'wait' },
  { id: 'first_commit_to_ready', label: 'First commit → ready for review', kind: 'active' },
  { id: 'ready_to_first_review', label: 'Ready for review → first review', kind: 'wait' },
  { id: 'first_review_to_approval', label: 'First review → final approval', kind: 'mixed' },
  { id: 'approval_to_merge', label: 'Final approval → merge', kind: 'wait' },
  { id: 'merge_to_release', label: 'Merge → release', kind: 'wait' },
];

const DEFAULTS = {
  agentBranchPrefixes: ['factory/', 'claude/', 'codex/', 'copilot/', 'agent/', 'devin/', 'cursor/', 'jules/'],
  agentLabels: ['agent', 'ai-generated', 'factory', 'ai'],
  agentAuthors: ['copilot-swe-agent', 'devin-ai-integration'],
  minSample: 5,
};

const HOUR = 3600 * 1000;

function hoursBetween(a, b) {
  if (!a || !b) return null;
  const h = (Date.parse(b) - Date.parse(a)) / HOUR;
  return Number.isFinite(h) ? h : null;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function stats(values) {
  const v = values.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  return { n: v.length, median: percentile(v, 0.5), p90: percentile(v, 0.9) };
}

function formatDuration(h) {
  if (h === null || h === undefined) return '–';
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

function classify(pr, cfg) {
  const branch = (pr.branch || '').toLowerCase();
  const author = (pr.author || '').toLowerCase();
  const labels = (pr.labels || []).map((l) => l.toLowerCase());
  const prefix = cfg.agentBranchPrefixes.find((p) => branch.startsWith(p.toLowerCase()));
  if (prefix) return { group: 'agent', by: `branch prefix ${prefix}` };
  const label = cfg.agentLabels.find((l) => labels.includes(l.toLowerCase()));
  if (label) return { group: 'agent', by: `label ${label}` };
  if (cfg.agentAuthors.some((a) => a.toLowerCase() === author)) return { group: 'agent', by: `author ${pr.author}` };
  if (pr.authorType === 'Bot' || author.endsWith('[bot]')) return { group: 'bot', by: 'bot account' };
  return { group: 'human', by: 'default' };
}

function reviewFacts(pr) {
  const own = (pr.author || '').toLowerCase();
  const reviews = (pr.reviews || [])
    .filter((r) => r.at && (r.by || '').toLowerCase() !== own && r.state !== 'PENDING')
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const first = reviews.length ? reviews[0].at : null;
  const approvals = reviews.filter((r) => r.state === 'APPROVED' && Date.parse(r.at) <= Date.parse(pr.mergedAt));
  const approval = approvals.length ? approvals[approvals.length - 1].at : null;
  return { first, approval };
}

function readyTime(pr, firstReview) {
  const limit = Date.parse(firstReview || pr.mergedAt);
  const ready = (pr.readyEvents || []).filter((t) => Date.parse(t) <= limit).sort();
  return ready.length ? ready[ready.length - 1] : pr.createdAt;
}

function releaseFor(mergedAt, releases) {
  return releases.find((r) => Date.parse(r) >= Date.parse(mergedAt)) || null;
}

function computePR(pr, releases) {
  const { first: firstReview, approval } = reviewFacts(pr);
  const ready = readyTime(pr, firstReview);
  const firstCommit = pr.firstCommit || null;
  const release = releaseFor(pr.mergedAt, releases);
  const clamp = (h) => (h === null ? null : Math.max(0, h));
  // A commit older than its issue is a branch that predated the ticket; there is no wait to measure.
  const issueWait = pr.issue ? hoursBetween(pr.issue.createdAt, firstCommit) : null;
  return {
    stages: {
      issue_to_first_commit: issueWait !== null && issueWait >= 0 ? issueWait : null,
      first_commit_to_ready: clamp(hoursBetween(firstCommit, ready)),
      ready_to_first_review: firstReview ? clamp(hoursBetween(ready, firstReview)) : null,
      first_review_to_approval: firstReview && approval ? clamp(hoursBetween(firstReview, approval)) : null,
      approval_to_merge: approval ? clamp(hoursBetween(approval, pr.mergedAt)) : null,
      merge_to_release: release ? clamp(hoursBetween(pr.mergedAt, release)) : null,
    },
    commit_to_merge: clamp(hoursBetween(firstCommit, pr.mergedAt)),
    ready_to_merge: clamp(hoursBetween(ready, pr.mergedAt)),
    reviewed: Boolean(firstReview),
    approved: Boolean(approval),
    released: Boolean(release),
    linkedIssue: Boolean(pr.issue),
    size: (pr.additions || 0) + (pr.deletions || 0),
  };
}

function groupSummary(items) {
  const stages = {};
  for (const s of STAGES) stages[s.id] = stats(items.map((i) => i.metrics.stages[s.id]));
  return {
    prs: items.length,
    stages,
    commit_to_merge: stats(items.map((i) => i.metrics.commit_to_merge)),
    ready_to_merge: stats(items.map((i) => i.metrics.ready_to_merge)),
    size: stats(items.map((i) => i.metrics.size)),
  };
}

function openQueue(openPRs, cfg, now) {
  const out = { agent: [], human: [], bot: [] };
  for (const pr of openPRs) {
    if (pr.isDraft) continue;
    const { group } = classify(pr, cfg);
    const { first } = reviewFacts({ ...pr, mergedAt: new Date(now).toISOString() });
    out[group].push({ ageH: hoursBetween(pr.createdAt, new Date(now).toISOString()), waiting: !first });
  }
  const res = {};
  for (const [g, list] of Object.entries(out)) {
    res[g] = {
      open: list.length,
      awaiting_first_review: list.filter((x) => x.waiting).length,
      age: stats(list.map((x) => x.ageH)),
    };
  }
  return res;
}

function summarize({ mergedPRs, openPRs, releases, since, until, repos, truncated }, cfgIn = {}, now = Date.now()) {
  const cfg = { ...DEFAULTS, ...cfgIn };
  const items = mergedPRs.map((pr) => ({ pr, cls: classify(pr, cfg), metrics: computePR(pr, releases) }));
  const by = (g) => items.filter((i) => i.cls.group === g);
  const people = items.filter((i) => i.cls.group !== 'bot');
  const days = Math.max(1, (Date.parse(until) - Date.parse(since)) / (24 * HOUR) + 1);
  const weeks = days / 7;

  const combined = groupSummary(people);
  const reliable = (st) => st.n >= cfg.minSample;
  const total = Object.values(combined.stages).filter(reliable).reduce((acc, s) => acc + (s.median || 0), 0);
  const agentSummary = groupSummary(by('agent'));
  const humanSummary = groupSummary(by('human'));
  const ranked = STAGES.filter((s) => s.kind !== 'active')
    .map((s) => ({
      id: s.id,
      label: s.label,
      kind: s.kind,
      ...combined.stages[s.id],
      share: total > 0 && reliable(combined.stages[s.id]) ? combined.stages[s.id].median / total : null,
      agent: agentSummary.stages[s.id],
      human: humanSummary.stages[s.id],
    }))
    .filter(reliable)
    .sort((a, b) => b.median - a.median);

  const groups = {};
  for (const g of ['agent', 'human', 'bot']) {
    groups[g] = { ...(g === 'agent' ? agentSummary : g === 'human' ? humanSummary : groupSummary(by(g))), merged_per_week: by(g).length / weeks };
  }

  const classification = {};
  for (const i of items) classification[i.cls.by] = (classification[i.cls.by] || 0) + 1;

  return {
    scope: { repos, since, until, days, truncated: Boolean(truncated), minSample: cfg.minSample },
    config: { agentBranchPrefixes: cfg.agentBranchPrefixes, agentLabels: cfg.agentLabels, agentAuthors: cfg.agentAuthors },
    merged: { total: items.length, agent: by('agent').length, human: by('human').length, bot: by('bot').length },
    classification,
    combined: { ...combined, merged_per_week: people.length / weeks },
    groups,
    top_waits: ranked.slice(0, 2),
    all_waits: ranked,
    open_queue: openQueue(openPRs, cfg, now),
    coverage: {
      people_prs: people.length,
      linked_issue: people.filter((i) => i.metrics.linkedIssue).length,
      reviewed: people.filter((i) => i.metrics.reviewed).length,
      approved: people.filter((i) => i.metrics.approved).length,
      released: people.filter((i) => i.metrics.released).length,
      releases_found: releases.length,
    },
    prs: items.map((i) => ({
      repo: i.pr.repo,
      number: i.pr.number,
      title: i.pr.title,
      url: i.pr.url,
      group: i.cls.group,
      size: i.metrics.size,
      ...i.metrics.stages,
      commit_to_merge: i.metrics.commit_to_merge,
      ready_to_merge: i.metrics.ready_to_merge,
    })),
  };
}

function cell(s, min) {
  if (!s || s.n === 0) return '–';
  const flag = s.n < min ? ' ⚠' : '';
  return `${formatDuration(s.median)} (p90 ${formatDuration(s.p90)}, n=${s.n})${flag}`;
}

function pct(x) {
  return x === null || x === undefined ? '–' : `${Math.round(x * 100)}%`;
}

function render(r) {
  const min = r.scope.minSample;
  const L = [];
  const m = r.merged;
  L.push(`**Scope:** ${r.scope.repos.join(', ')} · ${r.scope.since} to ${r.scope.until} · ${m.total} merged PRs (${m.agent} agent, ${m.human} human, ${m.bot} bot).`);
  if (r.scope.truncated) L.push('', '> ⚠ The PR limit was reached before the start of the range. Numbers cover only the most recently updated PRs.');
  L.push('', '### Where the time goes (agent and human PRs together)', '');
  L.push('| Stage | Kind | Median (p90, n) | Share of typical path |', '|---|---|---|---|');
  for (const s of STAGES) {
    const st = r.combined.stages[s.id];
    const total = Object.values(r.combined.stages).filter((x) => x.n >= min).reduce((a, x) => a + (x.median || 0), 0);
    const share = total > 0 && st.n >= min ? st.median / total : null;
    L.push(`| ${s.label} | ${s.kind} | ${cell(st, min)} | ${pct(share)} |`);
  }
  L.push('', `First commit → merge: ${cell(r.combined.commit_to_merge, min)}. Ready for review → merge: ${cell(r.combined.ready_to_merge, min)}.`);

  L.push('', '### Agent PRs vs. human PRs', '');
  L.push('| Stage | Agent | Human |', '|---|---|---|');
  for (const s of STAGES) L.push(`| ${s.label} | ${cell(r.groups.agent.stages[s.id], min)} | ${cell(r.groups.human.stages[s.id], min)} |`);
  L.push(`| First commit → merge | ${cell(r.groups.agent.commit_to_merge, min)} | ${cell(r.groups.human.commit_to_merge, min)} |`);
  L.push('');
  L.push('| | Agent | Human |', '|---|---|---|');
  L.push(`| Merged per week | ${r.groups.agent.merged_per_week.toFixed(1)} | ${r.groups.human.merged_per_week.toFixed(1)} |`);
  const size = (g) => (r.groups[g].size.n ? `${Math.round(r.groups[g].size.median)} lines (p90 ${Math.round(r.groups[g].size.p90)})` : '–');
  L.push(`| PR size, median | ${size('agent')} | ${size('human')} |`);

  L.push('', '### Open now (non-draft, as of this run)', '');
  L.push('| | Open | Awaiting first review | Median age |', '|---|---|---|---|');
  for (const g of ['agent', 'human']) {
    const q = r.open_queue[g];
    L.push(`| ${g === 'agent' ? 'Agent' : 'Human'} | ${q.open} | ${q.awaiting_first_review} | ${q.age.n ? formatDuration(q.age.median) : '–'} |`);
  }

  const c = r.coverage;
  L.push('', '### How much to trust this', '');
  L.push(`- ${c.linked_issue} of ${c.people_prs} PRs link a closing issue, so the "issue opened" stage covers only those.`);
  L.push(`- ${c.reviewed} reviewed and ${c.approved} approved before merge; the rest merged without a review or approval and are left out of the review stages.`);
  L.push(c.releases_found ? `- ${c.released} PRs were followed by a release (${c.releases_found} releases found).` : '- No releases were found, so the merge → release stage is empty.');
  L.push(`- Stages marked ⚠ have fewer than ${min} PRs behind them. They are left out of the share column and of the two longest waits.`);
  L.push('- Kinds are a classification of the stage, not measured touch time: GitHub does not record when someone is working. "Wait" stages are queue time; "active" is the time between the first commit and asking for review.');
  L.push('- Agent PRs were identified by: ' + (Object.keys(r.classification).filter((k) => k !== 'default' && k !== 'bot account').join('; ') || 'nothing matched') + '.');
  return L.join('\n');
}

module.exports = { STAGES, DEFAULTS, hoursBetween, percentile, stats, formatDuration, classify, reviewFacts, readyTime, computePR, summarize, render };
