'use strict';

// Regression test for the 3 Dec 2026 panel outage: the dashboard's
// inline <script> contained learnAction(this.dataset.id, 'approve')
// built from an escaped quote that collapsed inside panel.js's
// template literal, producing a SyntaxError in the served page. One
// syntax error kills the whole script block, so every nav tab and
// button in the panel stopped responding while login still worked.
// This test renders the real dashboard HTML and asserts that every
// inline script block parses, and that the Bank Contoh action buttons
// pass their action via data-action (no nested string literals).

const assert = require('node:assert');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${error.message}`);
  }
}

const panel = require('../panel.js');
const html = panel.getDashboardHtml();
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test('dashboard HTML contains at least one inline script block', () => {
  assert.ok(scripts.length >= 1, 'no inline <script> found in dashboard HTML');
});

test('every inline script block parses without a SyntaxError', () => {
  scripts.forEach((source, i) => {
    assert.doesNotThrow(
      () => new Function(source),
      `script block ${i} must parse (a single SyntaxError disables all panel buttons)`
    );
  });
});

test('Bank Contoh action buttons use data-action, not nested string literals', () => {
  assert.ok(
    !/learnAction\(this\.dataset\.id,\s*'/.test(html),
    'learnAction must not receive a quoted string literal inside the onclick attribute'
  );
  assert.ok(
    html.includes('learnAction(this.dataset.id, this.dataset.action)'),
    'learn buttons must pass the action through this.dataset.action'
  );
});

test('login page inline script parses too', () => {
  const loginHtml = panel.getLoginHtml();
  const loginScripts = [...loginHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(loginScripts.length >= 1, 'no inline <script> found in login HTML');
  loginScripts.forEach((source, i) => {
    assert.doesNotThrow(() => new Function(source), `login script block ${i} must parse`);
  });
});

console.log(`\n=== ${passed}/${passed + failed} tests passed ===`);
process.exit(failed > 0 ? 1 : 0);
