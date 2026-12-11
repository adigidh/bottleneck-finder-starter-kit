#!/usr/bin/env node
'use strict';
// Usage: node flow-map.cjs --repo owner/name [--repo ...] --since YYYY-MM-DD --until YYYY-MM-DD
//          [--host github.example.com] [--agent-branch-prefix a/,b/] [--agent-label x,y]
//          [--agent-author login,..] [--release-source auto|releases|merge] [--stale-days 14]
//          [--max-prs 500] [--out DIR] [--from-fixture FILE]
// Read-only. Writes flow-map-<since>_to_<until>.json to --out and prints the markdown tables.
// Exit: 0 ok, 1 no merged PRs in range, 2 bad input or GitHub error.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { summarize, render, DEFAULTS } = require('./lib.cjs');

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const HOST_RE = /^[A-Za-z0-9.-]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PAGE = 50;
const RELEASE_SOURCES = ['auto', 'releases', 'merge'];

function die(msg) {
  process.stderr.write(`flow-map: ${msg}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { repos: [], list: {} };
  const listFlags = new Set(['--agent-branch-prefix', '--agent-label', '--agent-author']);
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!k.startsWith('--') || v === undefined) die(`bad argument: ${k}`);
    i++;
    if (k === '--repo') o.repos.push(v);
    else if (listFlags.has(k)) o.list[k] = v.split(',').map((s) => s.trim()).filter(Boolean);
    else if (['--since', '--until', '--host', '--max-prs', '--out', '--from-fixture', '--release-source', '--stale-days'].includes(k)) o[k.slice(2)] = v;
    else die(`unknown option: ${k}`);
  }
  return o;
}

// Accepts owner/name or a full URL such as https://github.example.com/owner/name.
function parseRepo(arg, host) {
  const m = arg.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/);
  const h = m ? m[1] : host;
  const slug = m ? `${m[2]}/${m[3]}` : arg;
  if (!REPO_RE.test(slug)) die(`repository must look like owner/name: ${arg}`);
  if (h && !HOST_RE.test(h)) die(`invalid host: ${h}`);
  const [owner, name] = slug.split('/');
  return { owner, name, host: h || null };
}

function gql(host, query, vars) {
  const args = ['api', 'graphql'];
  if (host) args.push('--hostname', host);
  args.push('-f', `query=${query}`);
  for (const [k, v] of Object.entries(vars)) if (v !== null && v !== undefined) args.push('-f', `${k}=${v}`);
  try {
    return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (e) {
    const detail = (e.stderr || e.message || '').toString().trim().split('\n').slice(0, 3).join(' ');
    return die(`GitHub request failed (${detail}). Check that gh is authenticated and can read the repository.`);
  }
}

const AUTHOR_LABELS = `
  author { login __typename }
  labels(first: 20) { nodes { name } }
`;
const MERGED_FIELDS = `
  number title url createdAt mergedAt updatedAt isDraft headRefName additions deletions
  ${AUTHOR_LABELS}
  commits(first: 1) { nodes { commit { authoredDate } } }
  reviews(first: 100) { nodes { submittedAt state author { login } } }
  timelineItems(first: 30, itemTypes: [READY_FOR_REVIEW_EVENT]) { nodes { ... on ReadyForReviewEvent { createdAt } } }
  closingIssuesReferences(first: 1) { nodes { number createdAt } }
`;
const OPEN_FIELDS = `
  number title url createdAt updatedAt isDraft headRefName additions deletions
  ${AUTHOR_LABELS}
  reviews(first: 30) { nodes { submittedAt state author { login } } }
`;
const CLOSED_FIELDS = `
  number title url createdAt closedAt updatedAt isDraft headRefName
  ${AUTHOR_LABELS}
`;

const prQuery = (state, field, direction, fields) => `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){
  pullRequests(states:${state},first:${PAGE},after:$cursor,orderBy:{field:${field},direction:${direction}}){
    pageInfo{hasNextPage endCursor} nodes{${fields}}}}}`;
const MERGED_Q = prQuery('MERGED', 'UPDATED_AT', 'DESC', MERGED_FIELDS);
const CLOSED_Q = prQuery('CLOSED', 'UPDATED_AT', 'DESC', CLOSED_FIELDS);
const OPEN_Q = prQuery('OPEN', 'CREATED_AT', 'ASC', OPEN_FIELDS);
const RELEASES_Q = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{publishedAt isPrerelease isDraft}}}}`;

function normalize(n, repo) {
  const nodes = (conn) => (conn ? conn.nodes : []);
  const firstCommit = nodes(n.commits)[0];
  return {
    repo,
    number: n.number,
    title: n.title,
    url: n.url,
    createdAt: n.createdAt,
    mergedAt: n.mergedAt || null,
    closedAt: n.closedAt || null,
    isDraft: n.isDraft,
    branch: n.headRefName,
    author: n.author ? n.author.login : null,
    authorType: n.author ? n.author.__typename : null,
    labels: nodes(n.labels).map((l) => l.name),
    additions: n.additions || 0,
    deletions: n.deletions || 0,
    firstCommit: firstCommit ? firstCommit.commit.authoredDate : null,
    reviews: nodes(n.reviews).map((r) => ({ at: r.submittedAt, state: r.state, by: r.author ? r.author.login : null })),
    readyEvents: nodes(n.timelineItems).filter((t) => t.createdAt).map((t) => t.createdAt),
    issue: nodes(n.closingIssuesReferences)[0] || null,
  };
}

// Pages through a repository's pull requests. With stopBefore set, stops once a page is older than that
// time (history lists are newest-updated first); otherwise reads everything up to the cap.
function pagePRs(r, query, stopBefore, cap) {
  const repo = `${r.owner}/${r.name}`;
  const nodes = [];
  let cursor = null;
  let truncated = false;
  for (;;) {
    const res = gql(r.host, query, { owner: r.owner, name: r.name, cursor });
    if (!res.data || !res.data.repository) die(`repository not found or not readable: ${repo}`);
    const page = res.data.repository.pullRequests;
    nodes.push(...page.nodes);
    const last = page.nodes[page.nodes.length - 1];
    if (!page.pageInfo.hasNextPage || !last) break;
    if (stopBefore !== null && Date.parse(last.updatedAt) < stopBefore) break;
    if (nodes.length >= cap) {
      truncated = true;
      break;
    }
    cursor = page.pageInfo.endCursor;
  }
  return { nodes, truncated };
}

function fetchRepo(r, since, maxPrs, releaseSource) {
  const repo = `${r.owner}/${r.name}`;
  const startMs = Date.parse(`${since}T00:00:00Z`);
  const merged = pagePRs(r, MERGED_Q, startMs, maxPrs);
  const closed = pagePRs(r, CLOSED_Q, startMs, maxPrs);
  const open = pagePRs(r, OPEN_Q, null, maxPrs);
  let releases = [];
  if (releaseSource !== 'merge') {
    const rel = gql(r.host, RELEASES_Q, { owner: r.owner, name: r.name }).data.repository.releases.nodes;
    releases = rel.filter((x) => x.publishedAt && !x.isPrerelease && !x.isDraft).map((x) => x.publishedAt).sort();
  }
  return {
    merged: merged.nodes.filter((n) => n.mergedAt).map((n) => normalize(n, repo)),
    closed: closed.nodes.filter((n) => n.closedAt).map((n) => normalize(n, repo)),
    open: open.nodes.map((n) => normalize(n, repo)),
    releases,
    truncated: merged.truncated || closed.truncated,
    openTruncated: open.truncated,
  };
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!DATE_RE.test(o.since || '') || !DATE_RE.test(o.until || '')) die('--since and --until are required as YYYY-MM-DD');
  if (Date.parse(o.until) < Date.parse(o.since)) die('--until must not be before --since');
  const maxPrs = Number(o['max-prs'] || 500);
  if (!Number.isInteger(maxPrs) || maxPrs < 1) die('--max-prs must be a positive integer');
  const releaseSource = o['release-source'] || 'auto';
  if (!RELEASE_SOURCES.includes(releaseSource)) die(`--release-source must be one of ${RELEASE_SOURCES.join(', ')}`);
  const staleDays = Number(o['stale-days'] || DEFAULTS.staleDays);
  if (!Number.isInteger(staleDays) || staleDays < 1) die('--stale-days must be a positive integer');
  const outDir = o.out || '.';

  let data;
  if (o['from-fixture']) {
    data = JSON.parse(fs.readFileSync(o['from-fixture'], 'utf8'));
  } else {
    if (o.repos.length === 0) die('at least one --repo is required');
    data = { repos: [], mergedPRs: [], openPRs: [], closedPRs: [], releases: {}, truncated: false, openTruncated: false };
    for (const arg of o.repos) {
      const r = parseRepo(arg, o.host);
      const got = fetchRepo(r, o.since, maxPrs, releaseSource);
      const slug = `${r.owner}/${r.name}`;
      data.repos.push(slug);
      data.mergedPRs.push(...got.merged);
      data.closedPRs.push(...got.closed);
      data.openPRs.push(...got.open);
      data.releases[slug] = got.releases;
      data.truncated = data.truncated || got.truncated;
      data.openTruncated = data.openTruncated || got.openTruncated;
    }
  }

  const startMs = Date.parse(`${o.since}T00:00:00Z`);
  const endMs = Date.parse(`${o.until}T23:59:59Z`);
  const mergedPRs = data.mergedPRs.filter((p) => {
    const t = Date.parse(p.mergedAt);
    return t >= startMs && t <= endMs;
  });

  const closedPRs = (data.closedPRs || []).filter((p) => {
    const t = Date.parse(p.closedAt);
    return t >= startMs && t <= endMs;
  });

  const cfg = {
    releaseSource,
    staleDays,
    agentBranchPrefixes: o.list['--agent-branch-prefix'] || DEFAULTS.agentBranchPrefixes,
    agentLabels: o.list['--agent-label'] || DEFAULTS.agentLabels,
    agentAuthors: o.list['--agent-author'] || DEFAULTS.agentAuthors,
  };
  const result = summarize(
    {
      mergedPRs, openPRs: data.openPRs, closedPRs, releases: data.releases || {}, since: o.since, until: o.until,
      repos: data.repos || [], truncated: data.truncated, openTruncated: data.openTruncated,
    },
    cfg,
  );

  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `flow-map-${o.since}_to_${o.until}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  process.stdout.write(`${render(result)}\n\n<!-- data: ${file} -->\n`);
  process.exit(mergedPRs.length === 0 ? 1 : 0);
}

main();
