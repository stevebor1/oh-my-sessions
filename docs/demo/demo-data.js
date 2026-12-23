'use strict';

// Writes a small, made-up set of sessions under <root> for the README demo:
//   <root>\Users\dev\.claude\projects   Claude Code transcripts
//   <root>\Users\dev\.grok\sessions     Grok Build sessions
//   <root>\Users\dev\code\...           the project folders they ran in
//   <root>\tmp\claude\...               Claude Code scratchpads
// Nothing here comes from a real session.

const fs = require('fs');
const path = require('path');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function encodeClaude(p) {
  return p.replace(/[:\\]/g, '-');
}

function uuid(n) {
  const hex = n.toString(16).padStart(4, '0');
  return `${hex}c0de-7a1e-4b2d-9e3f-5a6b7c8d${hex}`;
}

function writeClaudeSession(home, { id, cwd, branch = 'main', title, turns, ageMs, padMessages = 0 }) {
  const dir = path.join(home, '.claude', 'projects', encodeClaude(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  const base = { cwd, gitBranch: branch, sessionId: id };
  turns.forEach(([role, text]) => {
    if (role === 'user') {
      lines.push({ ...base, type: 'user', message: { role: 'user', content: text } });
    } else {
      lines.push({ ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    }
  });
  for (let i = 0; i < padMessages; i++) {
    lines.push({ ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'x' } }] } });
  }
  lines.push({ type: 'ai-title', aiTitle: title, sessionId: id });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(file, t, t);
}

function writeGrokSession(home, { id, cwd, title, prompts, ageMs }) {
  const dir = path.join(home, '.grok', 'sessions', encodeURIComponent(cwd), id);
  fs.mkdirSync(dir, { recursive: true });
  const when = new Date(Date.now() - ageMs).toISOString();
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    info: { cwd },
    generated_title: title,
    last_active_at: when,
    message_count: prompts.length * 2,
  }));
  fs.writeFileSync(path.join(dir, 'chat_history.jsonl'), prompts
    .map((p) => JSON.stringify({ type: 'user', content: `<user_query>${p}</user_query>` }))
    .join('\n') + '\n');
}

function build(root) {
  const home = path.join(root, 'Users', 'dev');
  const code = path.join(home, 'code');
  const storefront = path.join(code, 'storefront');
  const billing = path.join(code, 'billing-api');
  const docs = path.join(code, 'docs-site');
  for (const p of [storefront, billing, docs]) fs.mkdirSync(path.join(p, '.git'), { recursive: true });

  const lead = uuid(1);
  const scratch = path.join(root, 'tmp', 'claude', '9f2c41aa7d3e', lead, 'scratchpad');
  fs.mkdirSync(scratch, { recursive: true });
  const briefPath = (name) => path.join(home, 'AppData', 'Local', 'Temp', 'claude', '9f2c41aa7d3e', lead, 'scratchpad', name);
  fs.writeFileSync(path.join(scratch, 'brief-SHOP-142-review.md'), '# SHOP-142 review brief\n\nReview the tax calculation change on feat/SHOP-142.\n');
  fs.writeFileSync(path.join(scratch, 'brief-SHOP-142-qa.md'), '# SHOP-142 QA brief\n\nTest checkout totals for US, EU and zero-rated orders.\n');
  fs.writeFileSync(path.join(scratch, 'plan.md'), '# Plan\n\n1. Tax rules per region\n2. Checkout totals\n3. Receipts\n');

  writeClaudeSession(home, {
    id: lead, cwd: storefront, branch: 'feat/SHOP-142', ageMs: 0.6 * HOUR,
    title: 'SHOP-142 tax calculation at checkout',
    turns: [
      ['user', 'SHOP-142: add sales tax to checkout totals. Rates come from the tax_rules table, by shipping region.'],
      ['assistant', 'I found the totals in src/checkout/totals.ts. I will add a TaxService that looks up the rate by shipping region and applies it after discounts.'],
      ['user', 'Zero-rated items (gift cards) must never be taxed.'],
      ['assistant', 'Added an exempt flag on product categories and covered gift cards with a test. Totals now show tax as its own line.'],
      ['user', 'Start a reviewer and a QA session on this branch.'],
      ['assistant', 'Wrote two briefs to the scratchpad and started both sessions. I will merge their findings here.'],
      ['user', 'The reviewer flagged rounding on multi-item orders. Fix it.'],
      ['assistant', 'Tax is now rounded once per order instead of per line, which matches the accounting rule. All 48 checkout tests pass.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(2), cwd: storefront, branch: 'feat/SHOP-142', ageMs: 0.4 * HOUR,
    title: 'SHOP-142 review brief',
    turns: [
      ['user', `Read your brief at ${briefPath('brief-SHOP-142-review.md')} and do what it says.`],
      ['assistant', 'Reviewed feat/SHOP-142. One issue: tax is rounded per line, so a 3-item order can be off by a cent.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(3), cwd: storefront, branch: 'feat/SHOP-142', ageMs: 0.5 * HOUR,
    title: 'SHOP-142 QA brief',
    turns: [
      ['user', `Read your brief at ${briefPath('brief-SHOP-142-qa.md')} and do what it says.`],
      ['assistant', 'Checked US, EU and zero-rated orders in the running app. All totals match the expected values.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(4), cwd: billing, ageMs: 3 * HOUR,
    title: 'Fix flaky invoice PDF test',
    turns: [
      ['user', 'invoice.pdf.test.ts fails about one run in ten on CI. Find out why.'],
      ['assistant', 'The test depends on the current time for the due date. I froze the clock in the test setup.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(5), cwd: docs, ageMs: 1.2 * DAY, padMessages: 190,
    title: 'Migrate docs site to Astro',
    turns: [
      ['user', 'Move the docs site from Jekyll to Astro and keep every URL working.'],
      ['assistant', 'Converted 64 pages and added redirects for the 3 that changed paths.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(6), cwd: billing, branch: 'feat/rate-limits', ageMs: 2.3 * DAY,
    title: 'Rate limiting for the public API',
    turns: [
      ['user', 'Add per-key rate limits to the public API: 100 requests a minute, configurable per plan.'],
      ['assistant', 'Added a token bucket per API key backed by Redis, with limits read from the plan table.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(7), cwd: path.join(code, 'storefront-worktrees', 'SHOP-118'), branch: 'feat/SHOP-118', ageMs: 4 * DAY,
    title: 'SHOP-118 discount codes',
    turns: [
      ['user', 'SHOP-118: support percentage and fixed-amount discount codes at checkout.'],
      ['assistant', 'Added a discount_codes table and applied codes before tax. Merged after review.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(8), cwd: storefront, branch: 'main', ageMs: 6 * DAY,
    title: 'Dark mode toggle in the header',
    turns: [
      ['user', 'Add a dark mode toggle to the site header and remember the choice.'],
      ['assistant', 'Added the toggle and stored the choice in localStorage, defaulting to the system setting.'],
    ],
  });
  writeClaudeSession(home, {
    id: uuid(9), cwd: path.join(code, 'graphql-spike'), ageMs: 19 * DAY,
    title: 'Explore a GraphQL schema for orders',
    turns: [
      ['user', 'Sketch a GraphQL schema for orders and line items.'],
      ['assistant', 'Drafted Order, LineItem and Customer types with cursor pagination.'],
    ],
  });
  writeGrokSession(home, {
    id: 'a3f1e2d4-0b6c-4c8e-9d7a-1e2f3a4b5c6d', cwd: billing, ageMs: 7 * HOUR,
    title: 'Compare Postgres and SQLite for usage analytics',
    prompts: ['Should usage analytics live in Postgres or a separate SQLite file per tenant?'],
  });
  writeGrokSession(home, {
    id: 'b4e2f3a5-1c7d-4d9f-8e6b-2f3a4b5c6d7e', cwd: docs, ageMs: 3.5 * DAY,
    title: 'Search for the docs site',
    prompts: ['What is the simplest way to add full-text search to a static docs site?'],
  });

  return { home, temp: path.join(root, 'tmp') };
}

module.exports = { build };
