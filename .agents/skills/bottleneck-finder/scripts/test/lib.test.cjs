'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classify, computePR, summarize, stats, formatDuration, DEFAULTS, render } = require('../lib.cjs');

const T = (h) => new Date(Date.UTC(2026, 10, 1) + h * 3600 * 1000).toISOString();

function pr(over = {}) {
  return {
    repo: 'o/r', number: 1, title: 't', url: 'u', createdAt: T(10), mergedAt: T(40), isDraft: false,
    branch: 'feat/x', author: 'alice', authorType: 'User', labels: [], additions: 10, deletions: 5,
    firstCommit: T(8), reviews: [], readyEvents: [], issue: null, ...over,
  };
}

test('stats: median and p90 with nulls dropped', () => {
  const s = stats([1, 2, 3, 4, null, 100]);
  assert.equal(s.n, 5);
  assert.equal(s.median, 3);
  assert.ok(s.p90 > 4 && s.p90 < 100);
  assert.deepEqual(stats([]), { n: 0, median: null, p90: null });
});

test('formatDuration', () => {
  assert.equal(formatDuration(0.5), '30m');
  assert.equal(formatDuration(5), '5.0h');
  assert.equal(formatDuration(72), '3.0d');
  assert.equal(formatDuration(null), '–');
});

test('classify: branch prefix beats bot author; labels; author list; bot; human', () => {
  assert.equal(classify(pr({ branch: 'factory/job-1', authorType: 'Bot', author: 'x[bot]' }), DEFAULTS).group, 'agent');
  assert.equal(classify(pr({ labels: ['AI-Generated'] }), DEFAULTS).group, 'agent');
  assert.equal(classify(pr({ author: 'Copilot-SWE-Agent' }), DEFAULTS).group, 'agent');
  assert.equal(classify(pr({ author: 'dependabot[bot]', authorType: 'Bot', branch: 'dependabot/npm/x' }), DEFAULTS).group, 'bot');
  assert.equal(classify(pr(), DEFAULTS).group, 'human');
});

test('computePR: full path with issue, review, approval and release', () => {
  const m = computePR(
    pr({
      issue: { number: 3, createdAt: T(0) },
      reviews: [
        { at: T(20), state: 'COMMENTED', by: 'bob' },
        { at: T(30), state: 'APPROVED', by: 'bob' },
      ],
    }),
    [T(100)],
  );
  assert.equal(m.stages.issue_to_first_commit, 8);
  assert.equal(m.stages.first_commit_to_ready, 2);
  assert.equal(m.stages.ready_to_first_review, 10);
  assert.equal(m.stages.first_review_to_approval, 10);
  assert.equal(m.stages.approval_to_merge, 10);
  assert.equal(m.stages.merge_to_release, 60);
  assert.equal(m.commit_to_merge, 32);
  assert.equal(m.size, 15);
});

test('computePR: author self-reviews and pending reviews are ignored', () => {
  const m = computePR(
    pr({ reviews: [{ at: T(12), state: 'COMMENTED', by: 'alice' }, { at: null, state: 'PENDING', by: 'bob' }] }),
    [],
  );
  assert.equal(m.reviewed, false);
  assert.equal(m.stages.ready_to_first_review, null);
  assert.equal(m.stages.approval_to_merge, null);
});

test('computePR: draft PR measures ready from the ready-for-review event', () => {
  const m = computePR(
    pr({ createdAt: T(10), readyEvents: [T(25)], reviews: [{ at: T(30), state: 'APPROVED', by: 'bob' }] }),
    [],
  );
  assert.equal(m.stages.first_commit_to_ready, 17);
  assert.equal(m.stages.ready_to_first_review, 5);
});

test('computePR: commit older than its issue yields no backlog wait; approval after merge is not used', () => {
  const m = computePR(
    pr({ issue: { number: 1, createdAt: T(9) }, reviews: [{ at: T(50), state: 'APPROVED', by: 'bob' }] }),
    [],
  );
  assert.equal(m.stages.issue_to_first_commit, null);
  assert.equal(m.approved, false);
});

test('computePR: release is the first one at or after merge', () => {
  const m = computePR(pr(), [T(5), T(42), T(90)]);
  assert.equal(m.stages.merge_to_release, 2);
});

test('summarize: splits groups, ranks waits, excludes bots from the combined view', () => {
  const mk = (i, branch, reviewDelay) =>
    pr({
      number: i, branch, createdAt: T(10), firstCommit: T(10), mergedAt: T(10 + reviewDelay + 2),
      reviews: [{ at: T(10 + reviewDelay), state: 'APPROVED', by: 'bob' }],
    });
  const mergedPRs = [
    ...[1, 2, 3, 4, 5].map((i) => mk(i, 'factory/j' + i, 2)),
    ...[6, 7, 8, 9, 10].map((i) => mk(i, 'feat/h' + i, 20)),
    pr({ number: 11, author: 'renovate[bot]', authorType: 'Bot', branch: 'renovate/x' }),
  ];
  const r = summarize({ mergedPRs, openPRs: [], releases: {}, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, {}, Date.parse(T(100)));
  assert.deepEqual(r.merged, { total: 11, agent: 5, human: 5, bot: 1 });
  assert.equal(r.groups.agent.stages.ready_to_first_review.median, 2);
  assert.equal(r.groups.human.stages.ready_to_first_review.median, 20);
  assert.equal(r.combined.stages.ready_to_first_review.n, 10);
  assert.equal(r.top_waits[0].id, 'ready_to_first_review');
  assert.ok(render(r).includes('Agent PRs vs. human PRs'));
});

test('summarize: open queue counts drafts and states per group and lists the oldest first', () => {
  const open = [
    pr({ number: 20, createdAt: T(0), mergedAt: null, branch: 'factory/a' }),
    pr({ number: 21, createdAt: T(-600), mergedAt: null, isDraft: true, additions: 400, deletions: 100 }),
    pr({ number: 22, createdAt: T(0), mergedAt: null, reviews: [{ at: T(5), state: 'COMMENTED', by: 'bob' }] }),
    pr({ number: 23, createdAt: T(0), mergedAt: null, reviews: [{ at: T(5), state: 'APPROVED', by: 'bob' }] }),
    pr({ number: 24, createdAt: T(0), mergedAt: null, author: 'dependabot[bot]', authorType: 'Bot', branch: 'dependabot/x' }),
  ];
  const r = summarize({ mergedPRs: [], openPRs: open, releases: {}, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, {}, Date.parse(T(48)));
  const q = r.open_queue;
  assert.equal(q.agent.open, 1);
  assert.equal(q.agent.awaiting_first_review, 1);
  assert.equal(q.agent.age.median, 48);
  assert.equal(q.human.open, 3);
  assert.equal(q.human.draft, 1);
  assert.equal(q.human.in_review, 1);
  assert.equal(q.human.approved_not_merged, 1);
  assert.equal(q.human.awaiting_first_review, 0);
  assert.equal(q.human.stale, 1);
  assert.equal(q.human.oldest_h, 648);
  assert.equal(q.bot.open, 1);
  assert.equal(q.oldest[0].number, 21);
  assert.equal(q.oldest[0].state, 'draft');
  assert.equal(q.oldest[0].size, 500);
  assert.ok(!q.oldest.some((o) => o.number === 24), 'bot PRs are not listed');
  assert.ok(render(r).includes('[o/r#21](u)'));
  assert.ok(render(r).includes('Not counted above: 1 open bot PRs (0 older than 14d).'));
});

test('summarize: closed without merge is a share of finished PRs per group', () => {
  const merged = [1, 2, 3].map((i) => pr({ number: i, branch: 'factory/m' + i }));
  const closed = [
    pr({ number: 10, branch: 'factory/c', createdAt: T(0), closedAt: T(24), mergedAt: null }),
    pr({ number: 11, createdAt: T(0), closedAt: T(48), mergedAt: null }),
  ];
  const r = summarize({ mergedPRs: merged, openPRs: [], closedPRs: closed, releases: {}, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, {}, Date.parse(T(100)));
  assert.equal(r.closed_without_merge.agent.closed, 1);
  assert.equal(r.closed_without_merge.agent.merged, 3);
  assert.equal(r.closed_without_merge.agent.share, 0.25);
  assert.equal(r.closed_without_merge.agent.open_before_close.median, 24);
  assert.equal(r.closed_without_merge.human.share, 1);
  assert.equal(r.closed_without_merge.human.merged, 0);
});

test('summarize: a stage with fewer than minSample PRs is neither ranked nor given a share', () => {
  const linked = (i) => pr({ number: i, issue: { number: i, createdAt: T(-500) }, firstCommit: T(8) });
  const plain = (i) => pr({ number: i, reviews: [{ at: T(20), state: 'APPROVED', by: 'bob' }] });
  const mergedPRs = [1, 2, 3].map(linked).concat([4, 5, 6, 7, 8, 9].map(plain));
  const r = summarize({ mergedPRs, openPRs: [], releases: {}, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, {}, Date.parse(T(100)));
  assert.equal(r.combined.stages.issue_to_first_commit.n, 3);
  assert.ok(!r.top_waits.some((w) => w.id === 'issue_to_first_commit'));
  assert.ok(!r.all_waits.some((w) => w.id === 'issue_to_first_commit'));
  const row = render(r).split('\n').find((l) => l.startsWith('| Issue opened'));
  assert.ok(row.endsWith('| – |'), row);
});

const withSize = (i, lines, reviewDelay = 4) =>
  pr({
    number: i, additions: lines, deletions: 0, createdAt: T(10), firstCommit: T(10), mergedAt: T(10 + reviewDelay + 1),
    reviews: [{ at: T(10 + reviewDelay), state: 'APPROVED', by: 'bob' }],
  });

test('summarize: waits are banded by PR size and the large-to-small ratio is reported', () => {
  const mergedPRs = [
    ...[1, 2, 3, 4, 5].map((i) => withSize(i, 50, 2)),
    ...[6, 7, 8, 9, 10].map((i) => withSize(i, 800, 10)),
    withSize(11, 200, 5),
  ];
  const r = summarize({ mergedPRs, openPRs: [], releases: {}, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, {}, Date.parse(T(100)));
  const [small, medium, large] = r.size.bands;
  assert.deepEqual([small.prs, medium.prs, large.prs], [5, 1, 5]);
  assert.equal(small.ready_to_first_review.median, 2);
  assert.equal(large.ready_to_first_review.median, 10);
  assert.equal(r.size.effect.ratio, 11 / 3);
  assert.equal(r.groups.human.large_share, 5 / 11);
  assert.ok(render(r).includes('3.7× as long'));
});

test('summarize: no size comparison when a band is too thin', () => {
  const mergedPRs = [1, 2, 3, 4, 5].map((i) => withSize(i, 50)).concat([withSize(6, 800), withSize(7, 800)]);
  const r = summarize({ mergedPRs, openPRs: [], releases: {}, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, {}, Date.parse(T(100)));
  assert.equal(r.size.effect, null);
  assert.ok(render(r).includes('Not enough PRs in both'));
});

test('release source auto: no releases anywhere ends the map at merge', () => {
  const mergedPRs = [1, 2, 3, 4, 5].map((i) => withSize(i, 50));
  const r = summarize({ mergedPRs, openPRs: [], releases: { 'o/r': [] }, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, {}, Date.parse(T(100)));
  assert.equal(r.scope.releaseSource, 'none');
  assert.ok(!r.all_waits.some((w) => w.id === 'merge_to_release'));
  const md = render(r);
  assert.ok(!md.includes('| Merge → release |'));
  assert.ok(md.includes('release is not measured'));
});

test('release source auto: releases are matched within their own repository', () => {
  const a = [1, 2, 3, 4, 5].map((i) => withSize(i, 50));
  const b = [6, 7, 8, 9, 10].map((i) => ({ ...withSize(i, 50), repo: 'o/b' }));
  const r = summarize(
    { mergedPRs: a.concat(b), openPRs: [], releases: { 'o/r': [T(100)], 'o/b': [] }, since: '2026-11-01', until: '2026-11-14', repos: ['o/r', 'o/b'] },
    {},
    Date.parse(T(200)),
  );
  assert.equal(r.scope.releaseSource, 'releases');
  assert.equal(r.scope.reposWithReleases, 1);
  assert.equal(r.coverage.released, 5);
  assert.equal(r.combined.stages.merge_to_release.n, 5);
  assert.ok(render(r).includes('| Merge → release |'));
});

test('release source merge: releases are ignored and the stage is hidden', () => {
  const mergedPRs = [1, 2, 3, 4, 5].map((i) => withSize(i, 50));
  const r = summarize({ mergedPRs, openPRs: [], releases: { 'o/r': [T(100)] }, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, { releaseSource: 'merge' }, Date.parse(T(200)));
  assert.equal(r.scope.releaseSource, 'merge');
  assert.equal(r.combined.stages.merge_to_release.n, 0);
  const md = render(r);
  assert.ok(!md.includes('| Merge → release |'));
  assert.ok(md.includes('treated as the release'));
});

test('release source releases: the stage is shown even when none were found', () => {
  const mergedPRs = [1, 2, 3, 4, 5].map((i) => withSize(i, 50));
  const r = summarize({ mergedPRs, openPRs: [], releases: {}, since: '2026-11-01', until: '2026-11-14', repos: ['o/r'] }, { releaseSource: 'releases' }, Date.parse(T(200)));
  assert.equal(r.scope.releaseSource, 'releases');
  assert.ok(render(r).includes('| Merge → release |'));
});
