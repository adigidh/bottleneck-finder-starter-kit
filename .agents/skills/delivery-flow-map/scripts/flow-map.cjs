#!/usr/bin/env node
'use strict';
// Usage: node flow-map.cjs --repo owner/name [--repo ...] --since YYYY-MM-DD --until YYYY-MM-DD
//          [--host github.example.com] [--agent-branch-prefix a/,b/] [--agent-label x,y]
//          [--agent-author login,..] [--max-prs 500] [--out DIR] [--from-fixture FILE]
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
    else if (['--since', '--until', '--host', '--max-prs', '--out', '--from-fixture'].includes(k)) o[k.slice(2)] = v;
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

const PR_FIELDS = `
  number title url createdAt mergedAt updatedAt isDraft headRefName additions deletions
  author { login __typename }
  labels(first: 20) { nodes { name } }
  commits(first: 1) { nodes { commit { authoredDate } } }
  reviews(first: 100) { nodes { submittedAt state author { login } } }
  timelineItems(first: 30, itemTypes: [READY_FOR_REVIEW_EVENT]) { nodes { ... on ReadyForReviewEvent { createdAt } } }
  closingIssuesReferences(first: 1) { nodes { number createdAt } }
`;

const MERGED_Q = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){
  pullRequests(states:MERGED,first:${PAGE},after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){
    pageInfo{hasNextPage endCursor} nodes{${PR_FIELDS}}}}}`;
const OPEN_Q = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  pullRequests(states:OPEN,first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{${PR_FIELDS}}}}}`;
const RELEASES_Q = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{publishedAt isPrerelease isDraft}}}}`;

function normalize(n, repo) {
  return {
    repo,
    number: n.number,
    title: n.title,
    url: n.url,
    createdAt: n.createdAt,
    mergedAt: n.mergedAt,
    isDraft: n.isDraft,
    branch: n.headRefName,
    author: n.author ? n.author.login : null,
    authorType: n.author ? n.author.__typename : null,
    labels: n.labels.nodes.map((l) => l.name),
    additions: n.additions,
    deletions: n.deletions,
    firstCommit: n.commits.nodes[0] ? n.commits.nodes[0].commit.authoredDate : null,
    reviews: n.reviews.nodes.map((r) => ({ at: r.submittedAt, state: r.state, by: r.author ? r.author.login : null })),
    readyEvents: n.timelineItems.nodes.filter((t) => t.createdAt).map((t) => t.createdAt),
    issue: n.closingIssuesReferences.nodes[0] || null,
  };
}

function fetchRepo(r, since, maxPrs) {
  const repo = `${r.owner}/${r.name}`;
  const startMs = Date.parse(`${since}T00:00:00Z`);
  const merged = [];
  let cursor = null;
  let truncated = false;
  for (;;) {
    const res = gql(r.host, MERGED_Q, { owner: r.owner, name: r.name, cursor });
    if (!res.data || !res.data.repository) die(`repository not found or not readable: ${repo}`);
    const page = res.data.repository.pullRequests;
    for (const n of page.nodes) if (n.mergedAt) merged.push({ node: n, repo });
    const last = page.nodes[page.nodes.length - 1];
    if (!page.pageInfo.hasNextPage || !last || Date.parse(last.updatedAt) < startMs) break;
    if (merged.length >= maxPrs) {
      truncated = true;
      break;
    }
    cursor = page.pageInfo.endCursor;
  }
  const open = gql(r.host, OPEN_Q, { owner: r.owner, name: r.name }).data.repository.pullRequests.nodes;
  const rel = gql(r.host, RELEASES_Q, { owner: r.owner, name: r.name }).data.repository.releases.nodes;
  return {
    merged: merged.map((m) => normalize(m.node, repo)),
    open: open.map((n) => normalize(n, repo)),
    releases: rel.filter((x) => x.publishedAt && !x.isPrerelease && !x.isDraft).map((x) => x.publishedAt),
    truncated,
  };
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!DATE_RE.test(o.since || '') || !DATE_RE.test(o.until || '')) die('--since and --until are required as YYYY-MM-DD');
  if (Date.parse(o.until) < Date.parse(o.since)) die('--until must not be before --since');
  const maxPrs = Number(o['max-prs'] || 500);
  if (!Number.isInteger(maxPrs) || maxPrs < 1) die('--max-prs must be a positive integer');
  const outDir = o.out || '.';

  let data;
  if (o['from-fixture']) {
    data = JSON.parse(fs.readFileSync(o['from-fixture'], 'utf8'));
  } else {
    if (o.repos.length === 0) die('at least one --repo is required');
    data = { repos: [], mergedPRs: [], openPRs: [], releases: [], truncated: false };
    for (const arg of o.repos) {
      const r = parseRepo(arg, o.host);
      const got = fetchRepo(r, o.since, maxPrs);
      data.repos.push(`${r.owner}/${r.name}`);
      data.mergedPRs.push(...got.merged);
      data.openPRs.push(...got.open);
      data.releases.push(...got.releases);
      data.truncated = data.truncated || got.truncated;
    }
    data.releases.sort();
  }

  const startMs = Date.parse(`${o.since}T00:00:00Z`);
  const endMs = Date.parse(`${o.until}T23:59:59Z`);
  const mergedPRs = data.mergedPRs.filter((p) => {
    const t = Date.parse(p.mergedAt);
    return t >= startMs && t <= endMs;
  });

  const cfg = {
    agentBranchPrefixes: o.list['--agent-branch-prefix'] || DEFAULTS.agentBranchPrefixes,
    agentLabels: o.list['--agent-label'] || DEFAULTS.agentLabels,
    agentAuthors: o.list['--agent-author'] || DEFAULTS.agentAuthors,
  };
  const result = summarize(
    { mergedPRs, openPRs: data.openPRs, releases: data.releases, since: o.since, until: o.until, repos: data.repos || [], truncated: data.truncated },
    cfg,
  );

  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `flow-map-${o.since}_to_${o.until}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  process.stdout.write(`${render(result)}\n\n<!-- data: ${file} -->\n`);
  process.exit(mergedPRs.length === 0 ? 1 : 0);
}

main();
