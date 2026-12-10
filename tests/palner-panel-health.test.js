const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPanelServer } = require('../panel');

test('panel serves an unauthenticated /health liveness probe', async (t) => {
  const server = createPanelServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-type') || '', /application\/json/);
  const healthBody = await health.json();
  assert.equal(healthBody.status, 'ok');
  // The payload names the app version so the live bundle is verifiable
  // from outside (daily-audit follow-up, Dec 2026).
  assert.equal(typeof healthBody.version, 'string');
  assert.ok(healthBody.version.length > 0);
  // Security headers are applied to the probe response as well.
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');

  // The login badge shows the real app version, not the old hardcoded
  // v1.0.0 (daily-audit follow-up, Dec 2026).
  const login = await fetch(`http://127.0.0.1:${port}/login`);
  assert.equal(login.status, 200);
  const loginHtml = await login.text();
  assert.ok(!loginHtml.includes('v1.0.0'), 'login badge must not show the hardcoded v1.0.0');
  assert.match(loginHtml, /brand-badge">v[^<]+</);

  // The dashboard itself still requires a session.
  const root = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/login');
});
