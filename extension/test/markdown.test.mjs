/**
 * shared/markdown.js: the island renders the agent's final answer with it.
 * The answer is untrusted (model output built from web pages), so the
 * renderer must never create elements from raw HTML or unsafe links.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { renderMarkdown, looksLikeMarkdown } = require(path.join(ROOT, 'shared/markdown.js'));

function render(md) {
  const { document } = new JSDOM('<!doctype html><body></body>').window;
  const div = document.createElement('div');
  div.append(renderMarkdown(md, document));
  return div;
}

test('basic blocks and inline styles', () => {
  const el = render('### Result\n\n**Cheapest: Flipkart** at *₹4,200* and `code` ~~old~~\nsecond line\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n> quoted\n\n---');
  assert.equal(el.querySelector('h5').textContent, 'Result');
  assert.equal(el.querySelector('strong').textContent, 'Cheapest: Flipkart');
  assert.equal(el.querySelector('em').textContent, '₹4,200');
  assert.equal(el.querySelector('code').textContent, 'code');
  assert.equal(el.querySelector('del').textContent, 'old');
  assert.ok(el.querySelector('p br'), 'single newline kept as a line break');
  assert.deepEqual([...el.querySelectorAll('ul > li')].map((li) => li.firstChild.textContent), ['one', 'two', 'nested']);
  assert.equal(el.querySelector('ul li ul li').textContent, 'nested');
  assert.equal(el.querySelectorAll('ol > li').length, 2);
  assert.equal(el.querySelector('blockquote').textContent, 'quoted');
  assert.ok(el.querySelector('hr'));
});

test('tables with alignment, links and placeholders in cells', () => {
  const el = render('| Site | Price | Note |\n|:---|---:|---|\n| [Amazon](https://amazon.in/x) | ₹4,500 | for [EMAIL_1] |\n| Flipkart | **₹4,200** |\n');
  const rows = el.querySelectorAll('tbody tr');
  assert.equal(el.querySelectorAll('th').length, 3);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].children.length, 3, 'short rows are padded');
  assert.equal(el.querySelector('th').style.textAlign, 'left');
  assert.equal(rows[0].children[1].style.textAlign, 'right');
  const a = rows[0].querySelector('a');
  assert.equal(a.href, 'https://amazon.in/x');
  assert.equal(a.target, '_blank');
  assert.equal(a.rel, 'noopener noreferrer');
  assert.equal(rows[0].querySelector('.md-token').textContent, 'EMAIL_1');
  assert.equal(rows[1].querySelector('strong').textContent, '₹4,200');
});

test('placeholders become chips, never links', () => {
  const el = render('Sent to [EMAIL_1] and [PHONE_2]; card [REDACTED].');
  assert.deepEqual([...el.querySelectorAll('.md-token')].map((s) => s.textContent), ['EMAIL_1', 'PHONE_2', 'redacted']);
  assert.equal(el.querySelectorAll('a').length, 0);
});

test('raw HTML and scripts stay plain text', () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(1)> <b>bold</b> <iframe src="https://evil"></iframe>';
  const el = render(evil + '\n\n| <img src=x onerror=1> | b |\n|---|---|\n| <svg onload=1> | c |');
  assert.equal(el.querySelectorAll('script, img, iframe, svg, b').length, 0);
  assert.ok(el.textContent.includes('<script>alert(1)</script>'));
  for (const node of el.querySelectorAll('*')) {
    for (const attr of node.attributes) assert.ok(!/^on/i.test(attr.name), `event handler attribute ${attr.name}`);
  }
});

test('only http(s) links survive', () => {
  const el = render([
    '[a](javascript:alert(1))',
    '[b](JaVaScRiPt:alert(1))',
    '[c](data:text/html,<script>alert(1)</script>)',
    '[d](vbscript:msgbox)',
    '[e](file:///etc/passwd)',
    '[f](/relative)',
    '[ok](https://example.com/path?q=1)',
    'bare https://example.org/page. done',
  ].join('\n\n'));
  const links = [...el.querySelectorAll('a')].map((a) => a.href);
  assert.deepEqual(links, ['https://example.com/path?q=1', 'https://example.org/page']);
  assert.ok(el.textContent.includes('a') && el.textContent.includes('f'), 'unsafe link text is kept');
  assert.ok(!el.innerHTML.includes('javascript:') || !el.querySelector('[href^="javascript"]'));
});

test('code blocks are verbatim text', () => {
  const el = render('```html\n<b>x</b> **not bold**\n```');
  assert.equal(el.querySelector('pre code').textContent, '<b>x</b> **not bold**');
  assert.equal(el.querySelectorAll('b, strong').length, 0);
});

test('word-internal underscores and lone asterisks are left alone', () => {
  const el = render('use snake_case_name and 2 * 3 * 4');
  assert.equal(el.querySelectorAll('em, strong').length, 0);
  assert.equal(el.textContent, 'use snake_case_name and 2 * 3 * 4');
});

test('huge or deeply nested input does not hang', () => {
  const start = Date.now();
  render('**'.repeat(5000) + '[x]('.repeat(2000) + '> '.repeat(500) + 'deep');
  render('| a |\n|---|\n' + '| x |\n'.repeat(5000));
  assert.ok(Date.now() - start < 3000);
});

test('looksLikeMarkdown', () => {
  assert.ok(looksLikeMarkdown('**bold**'));
  assert.ok(looksLikeMarkdown('- item'));
  assert.ok(!looksLikeMarkdown('Plain sentence, nothing else.'));
});
