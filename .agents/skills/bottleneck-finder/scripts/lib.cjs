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
  releaseSource: 'auto',
  staleDays: 14,
  sizeBounds: [100, 400],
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

function visibleStages(releaseSource) {
  return releaseSource === 'releases' ? STAGES : STAGES.filter((s) => s.id !== 'merge_to_release');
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

function groupSummary(items, largeAbove) {
  const stages = {};
  for (const s of STAGES) stages[s.id] = stats(items.map((i) => i.metrics.stages[s.id]));
  return {
    prs: items.length,
    stages,
    commit_to_merge: stats(items.map((i) => i.metrics.commit_to_merge)),
    ready_to_merge: stats(items.map((i) => i.metrics.ready_to_merge)),
    size: stats(items.map((i) => i.metrics.size)),
    large_share: items.length ? items.filter((i) => i.metrics.size > largeAbove).length / items.length : null,
  };
}

function sizeBands(items, bounds, minSample) {
  const [a, b] = bounds;
  const defs = [
    { id: 'small', label: `up to ${a} lines`, has: (n) => n <= a },
    { id: 'medium', label: `${a + 1}–${b} lines`, has: (n) => n > a && n <= b },
    { id: 'large', label: `over ${b} lines`, has: (n) => n > b },
  ];
  const bands = defs.map((d) => {
    const inBand = items.filter((i) => d.has(i.metrics.size));
    return {
      id: d.id,
      label: d.label,
      prs: inBand.length,
      ready_to_first_review: stats(inBand.map((i) => i.metrics.stages.ready_to_first_review)),
      first_review_to_approval: stats(inBand.map((i) => i.metrics.stages.first_review_to_approval)),
      approval_to_merge: stats(inBand.map((i) => i.metrics.stages.approval_to_merge)),
      ready_to_merge: stats(inBand.map((i) => i.metrics.ready_to_merge)),
    };
  });
  const small = bands[0].ready_to_merge;
  const large = bands[2].ready_to_merge;
  const comparable = small.n >= minSample && large.n >= minSample && small.median > 0;
  return {
    bands,
    effect: comparable ? { metric: 'ready_to_merge', small: bands[0].label, large: bands[2].label, ratio: large.median / small.median } : null,
  };
}

function openQueue(openPRs, cfg, now) {
  const nowIso = new Date(now).toISOString();
  const staleH = cfg.staleDays * 24;
  const byGroup = { agent: [], human: [], bot: [] };
  for (const pr of openPRs) {
    const { group } = classify(pr, cfg);
    const { first, approval } = reviewFacts({ ...pr, mergedAt: nowIso });
    const state = pr.isDraft ? 'draft' : approval ? 'approved' : first ? 'in_review' : 'awaiting_review';
    byGroup[group].push({ pr, group, state, ageH: hoursBetween(pr.createdAt, nowIso) });
  }
  const res = {};
  for (const [g, list] of Object.entries(byGroup)) {
    const count = (st) => list.filter((x) => x.state === st).length;
    res[g] = {
      open: list.length,
      draft: count('draft'),
      awaiting_first_review: count('awaiting_review'),
      in_review: count('in_review'),
      approved_not_merged: count('approved'),
      stale: list.filter((x) => x.ageH > staleH).length,
      age: stats(list.map((x) => x.ageH)),
      oldest_h: list.length ? Math.max(...list.map((x) => x.ageH)) : null,
    };
  }
  res.staleDays = cfg.staleDays;
  res.oldest = [...byGroup.agent, ...byGroup.human]
    .sort((a, b) => b.ageH - a.ageH)
    .slice(0, 5)
    .map((x) => ({
      repo: x.pr.repo,
      number: x.pr.number,
      title: x.pr.title,
      url: x.pr.url,
      group: x.group,
      state: x.state,
      ageH: x.ageH,
      size: (x.pr.additions || 0) + (x.pr.deletions || 0),
    }));
  return res;
}

function closedWithoutMerge(closedPRs, mergedItems, cfg) {
  const closed = closedPRs.map((pr) => ({ pr, group: classify(pr, cfg).group }));
  const res = {};
  for (const g of ['agent', 'human']) {
    const mine = closed.filter((c) => c.group === g);
    const merged = mergedItems.filter((i) => i.cls.group === g).length;
    const finished = mine.length + merged;
    res[g] = {
      closed: mine.length,
      merged,
      share: finished ? mine.length / finished : null,
      open_before_close: stats(mine.map((c) => hoursBetween(c.pr.createdAt, c.pr.closedAt))),
    };
  }
  return res;
}

function summarize({ mergedPRs, openPRs, closedPRs = [], releases = {}, since, until, repos, truncated, openTruncated }, cfgIn = {}, now = Date.now()) {
  const cfg = { ...DEFAULTS, ...cfgIn };
  const reposWithReleases = Object.keys(releases).filter((k) => releases[k].length);
  const releaseSource = cfg.releaseSource === 'merge' ? 'merge' : cfg.releaseSource === 'releases' || reposWithReleases.length ? 'releases' : 'none';
  const releasesFor = (pr) => (releaseSource === 'releases' ? releases[pr.repo] || [] : []);
  const items = mergedPRs.map((pr) => ({ pr, cls: classify(pr, cfg), metrics: computePR(pr, releasesFor(pr)) }));
  const by = (g) => items.filter((i) => i.cls.group === g);
  const people = items.filter((i) => i.cls.group !== 'bot');
  const days = Math.max(1, (Date.parse(until) - Date.parse(since)) / (24 * HOUR) + 1);
  const weeks = days / 7;
  const largeAbove = cfg.sizeBounds[1];

  const combined = groupSummary(people, largeAbove);
  const reliable = (st) => st.n >= cfg.minSample;
  const total = Object.values(combined.stages).filter(reliable).reduce((acc, s) => acc + (s.median || 0), 0);
  const agentSummary = groupSummary(by('agent'), largeAbove);
  const humanSummary = groupSummary(by('human'), largeAbove);
  const ranked = visibleStages(releaseSource)
    .filter((s) => s.kind !== 'active')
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
    groups[g] = { ...(g === 'agent' ? agentSummary : g === 'human' ? humanSummary : groupSummary(by(g), largeAbove)), merged_per_week: by(g).length / weeks };
  }

  const classification = {};
  for (const i of items) classification[i.cls.by] = (classification[i.cls.by] || 0) + 1;

  return {
    scope: {
      repos, since, until, days, truncated: Boolean(truncated), openTruncated: Boolean(openTruncated), minSample: cfg.minSample,
      releaseSource, reposWithReleases: reposWithReleases.length, staleDays: cfg.staleDays, sizeBounds: cfg.sizeBounds,
    },
    config: { agentBranchPrefixes: cfg.agentBranchPrefixes, agentLabels: cfg.agentLabels, agentAuthors: cfg.agentAuthors },
    merged: { total: items.length, agent: by('agent').length, human: by('human').length, bot: by('bot').length },
    classification,
    combined: { ...combined, merged_per_week: people.length / weeks },
    groups,
    top_waits: ranked.slice(0, 2),
    all_waits: ranked,
    size: sizeBands(people, cfg.sizeBounds, cfg.minSample),
    open_queue: openQueue(openPRs, cfg, now),
    closed_without_merge: closedWithoutMerge(closedPRs, items, cfg),
    coverage: {
      people_prs: people.length,
      linked_issue: people.filter((i) => i.metrics.linkedIssue).length,
      reviewed: people.filter((i) => i.metrics.reviewed).length,
      approved: people.filter((i) => i.metrics.approved).length,
      released: people.filter((i) => i.metrics.released).length,
      releases_found: Object.values(releases).reduce((n, list) => n + list.length, 0),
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

const STATE_LABEL = { draft: 'Draft', awaiting_review: 'Awaiting first review', in_review: 'In review', approved: 'Approved, not merged' };

function link(p) {
  const title = String(p.title || '').replace(/\s+/g, ' ').replace(/[|\[\]]/g, ' ').slice(0, 60).trim();
  return `[${p.repo}#${p.number}](${p.url}) ${title}`;
}

function render(r) {
  const min = r.scope.minSample;
  const source = r.scope.releaseSource;
  const stages = visibleStages(source);
  const bound = r.scope.sizeBounds[1];
  const L = [];
  const m = r.merged;
  L.push(`**Scope:** ${r.scope.repos.join(', ')} · ${r.scope.since} to ${r.scope.until} · ${m.total} merged PRs (${m.agent} agent, ${m.human} human, ${m.bot} bot).`);
  if (r.scope.truncated) L.push('', '> ⚠ The PR limit was reached before the start of the range. Numbers cover only the most recently updated PRs.');
  if (r.scope.openTruncated) L.push('', '> ⚠ The open PR list hit the PR limit. The oldest open PRs are kept and the newest are missing from the open counts.');
  L.push('', '### Where the time goes (agent and human PRs together)', '');
  L.push('| Stage | Kind | Median (p90, n) | Share of typical path |', '|---|---|---|---|');
  const total = Object.values(r.combined.stages).filter((x) => x.n >= min).reduce((a, x) => a + (x.median || 0), 0);
  for (const s of stages) {
    const st = r.combined.stages[s.id];
    const share = total > 0 && st.n >= min ? st.median / total : null;
    L.push(`| ${s.label} | ${s.kind} | ${cell(st, min)} | ${pct(share)} |`);
  }
  L.push('', `First commit → merge: ${cell(r.combined.commit_to_merge, min)}. Ready for review → merge: ${cell(r.combined.ready_to_merge, min)}.`);
  if (source === 'none') L.push('', '_The map ends at merge: no GitHub Releases were found, so release is not measured._');
  if (source === 'merge') L.push('', '_The map ends at merge, which is treated as the release (`--release-source merge`). Any gap between merge and deploy is not measured._');

  L.push('', '### Wait by PR size (agent and human PRs together)', '');
  L.push('| PR size | PRs | Ready → first review | First review → approval | Approval → merge | Ready → merge |', '|---|---|---|---|---|---|');
  for (const b of r.size.bands) {
    L.push(`| ${b.label} | ${b.prs} | ${cell(b.ready_to_first_review, min)} | ${cell(b.first_review_to_approval, min)} | ${cell(b.approval_to_merge, min)} | ${cell(b.ready_to_merge, min)} |`);
  }
  const e = r.size.effect;
  L.push('', e
    ? `PRs ${e.large} took ${e.ratio.toFixed(1)}× as long from ready to merge as PRs ${e.small} (medians). This is an association, not a cause: larger PRs may also be more complex.`
    : `Not enough PRs in both the smallest and largest size band (at least ${min} each) to compare them.`);

  L.push('', '### Agent PRs vs. human PRs', '');
  L.push('| Stage | Agent | Human |', '|---|---|---|');
  for (const s of stages) L.push(`| ${s.label} | ${cell(r.groups.agent.stages[s.id], min)} | ${cell(r.groups.human.stages[s.id], min)} |`);
  L.push(`| First commit → merge | ${cell(r.groups.agent.commit_to_merge, min)} | ${cell(r.groups.human.commit_to_merge, min)} |`);
  L.push('');
  L.push('| | Agent | Human |', '|---|---|---|');
  const perWeek = (x) => (x > 0 && x < 0.1 ? x.toFixed(2) : x.toFixed(1));
  L.push(`| Merged per week | ${perWeek(r.groups.agent.merged_per_week)} | ${perWeek(r.groups.human.merged_per_week)} |`);
  const size = (g) => (r.groups[g].size.n ? `${Math.round(r.groups[g].size.median)} lines (p90 ${Math.round(r.groups[g].size.p90)})` : '–');
  L.push(`| PR size, median | ${size('agent')} | ${size('human')} |`);
  L.push(`| PRs over ${bound} lines | ${pct(r.groups.agent.large_share)} | ${pct(r.groups.human.large_share)} |`);

  const q = r.open_queue;
  L.push('', '### Open now, including drafts (as of this run)', '');
  L.push(`| | Open | Draft | Awaiting first review | In review | Approved, not merged | Open over ${q.staleDays}d | Median age | Oldest |`, '|---|---|---|---|---|---|---|---|---|');
  for (const g of ['agent', 'human']) {
    const x = q[g];
    L.push(`| ${g === 'agent' ? 'Agent' : 'Human'} | ${x.open} | ${x.draft} | ${x.awaiting_first_review} | ${x.in_review} | ${x.approved_not_merged} | ${x.stale} | ${x.age.n ? formatDuration(x.age.median) : '–'} | ${formatDuration(x.oldest_h)} |`);
  }
  if (q.bot.open) L.push('', `Not counted above: ${q.bot.open} open bot PRs (${q.bot.stale} older than ${q.staleDays}d).`);
  if (q.oldest.length) {
    L.push('', 'Oldest open PRs (agent and human):', '', '| PR | Who | State | Age | Size |', '|---|---|---|---|---|');
    for (const o of q.oldest) L.push(`| ${link(o)} | ${o.group === 'agent' ? 'Agent' : 'Human'} | ${STATE_LABEL[o.state]} | ${formatDuration(o.ageH)} | ${o.size} lines |`);
  }

  const cw = r.closed_without_merge;
  L.push('', '### Closed without merging (in the date range)', '');
  L.push('| | Closed without merge | Merged | Share closed without merge | Median time open before closing |', '|---|---|---|---|---|');
  for (const g of ['agent', 'human']) {
    const x = cw[g];
    const flag = x.closed + x.merged > 0 && x.closed + x.merged < min ? ' ⚠' : '';
    L.push(`| ${g === 'agent' ? 'Agent' : 'Human'} | ${x.closed} | ${x.merged} | ${pct(x.share)}${flag} | ${x.open_before_close.n ? formatDuration(x.open_before_close.median) : '–'} |`);
  }

  const c = r.coverage;
  L.push('', '### How much to trust this', '');
  L.push(`- ${c.linked_issue} of ${c.people_prs} PRs link a closing issue, so the "issue opened" stage covers only those.`);
  L.push(`- ${c.reviewed} reviewed and ${c.approved} approved before merge; the rest merged without a review or approval and are left out of the review stages.`);
  if (source === 'releases') L.push(`- ${c.released} PRs were followed by a release (${c.releases_found} releases found in ${r.scope.reposWithReleases} of ${r.scope.repos.length} repositories). PRs in repositories without releases are left out of that stage.`);
  else if (source === 'merge') L.push('- Merge is treated as the release, so lead time ends at merge.');
  else L.push('- No releases were found, so release is not measured and lead time ends at merge.');
  L.push(`- Stages marked ⚠ have fewer than ${min} PRs behind them. They are left out of the share column and of the two longest waits.`);
  L.push('- Kinds are a classification of the stage, not measured touch time: GitHub does not record when someone is working. "Wait" stages are queue time; "active" is the time between the first commit and asking for review.');
  L.push('- PR size is lines added plus lines deleted, as GitHub reports it. Generated files and lockfiles count, so a few huge diffs can distort a size band.');
  L.push(`- Open PR age counts from when the PR was opened, including time as a draft. "Open over ${q.staleDays}d" uses that age. Bot PRs are reported on one line and not counted in the table.`);
  L.push('- "Closed without merge" includes PRs that were superseded or opened by mistake, not only abandoned work.');
  L.push('- Agent PRs were identified by: ' + (Object.keys(r.classification).filter((k) => k !== 'default' && k !== 'bot account').join('; ') || 'nothing matched') + '.');
  return L.join('\n');
}

module.exports = { STAGES, DEFAULTS, hoursBetween, percentile, stats, formatDuration, classify, reviewFacts, readyTime, computePR, summarize, render };
