const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.ALLOW_PRIVATE_AI_HOSTS = 'true';
delete process.env.AI_API_KEY;

const { safeFetch } = require('../safe_http');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

function localLookup(address = '127.0.0.1') {
  return async () => [{ address, family: address.includes(':') ? 6 : 4 }];
}

test('safeFetch bounds DNS resolution time with the same overall request timeout', async () => {
  let settled = false;
  let result;
  const pending = safeFetch('https://dns-timeout.invalid/', { timeoutMs: 30 }, {
    lookup: () => new Promise(() => {}),
  }).then(
    () => { settled = true; result = 'resolved'; },
    (error) => { settled = true; result = error.code; },
  );

  await delay(90);
  assert.equal(settled, true, 'DNS resolution must not outlive the request timeout');
  assert.equal(result, 'ETIMEDOUT');
  await pending;
});

test('safeFetch enforces a wall-clock timeout even when the server keeps sending bytes', async () => {
  let interval;
  let response;
  const server = http.createServer((_req, res) => {
    response = res;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    interval = setInterval(() => res.write('x'), 10);
  });
  const port = await listen(server);
  let settled = false;
  let result;
  const pending = safeFetch(`http://trickle.invalid:${port}/`, {
    timeoutMs: 60,
    maxResponseBytes: 1024,
  }, { lookup: localLookup() }).then(
    () => { settled = true; result = 'resolved'; },
    (error) => { settled = true; result = error.code; },
  );

  try {
    await delay(130);
    assert.equal(settled, true, 'an active response stream must still hit the total timeout');
    assert.equal(result, 'ETIMEDOUT');
  } finally {
    clearInterval(interval);
    if (response && !response.destroyed) response.end();
    await close(server);
    await pending;
  }
});

test('safeFetch rejects redirects instead of following them', async () => {
  let targetReached = false;
  const target = http.createServer((_req, res) => {
    targetReached = true;
    res.end('should not be reached');
  });
  const targetPort = await listen(target);
  const source = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/private` });
    res.end();
  });
  const sourcePort = await listen(source);
  try {
    await assert.rejects(
      safeFetch(`http://redirect.invalid:${sourcePort}/`, {}, { lookup: localLookup() }),
      /redirect/i,
    );
    assert.equal(targetReached, false);
  } finally {
    await close(source);
    await close(target);
  }
});

test('safeFetch rejects private DNS answers in production before connecting', async () => {
  const server = http.createServer((_req, res) => res.end('must not be reached'));
  const port = await listen(server);
  const previousEnv = process.env.NODE_ENV;
  const previousPrivateOptIn = process.env.ALLOW_PRIVATE_AI_HOSTS;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_PRIVATE_AI_HOSTS;
    await assert.rejects(
      safeFetch(`http://rebind.invalid:${port}/`, {}, { lookup: localLookup('127.0.0.1') }),
      /SSRF|private/i,
    );
  } finally {
    process.env.NODE_ENV = previousEnv;
    if (previousPrivateOptIn === undefined) delete process.env.ALLOW_PRIVATE_AI_HOSTS;
    else process.env.ALLOW_PRIVATE_AI_HOSTS = previousPrivateOptIn;
    await close(server);
  }
});

test('safeFetch enforces the response byte limit', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('0123456789abcdef');
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      safeFetch(`http://large.invalid:${port}/`, { maxResponseBytes: 8 }, { lookup: localLookup() }),
      /limit|exceeds/i,
    );
  } finally {
    await close(server);
  }
});

test('safeFetch rejects oversized request bodies before DNS lookup', async () => {
  let lookupCalled = false;
  await assert.rejects(
    safeFetch('https://request-too-large.invalid/', {
      method: 'POST',
      body: 'x'.repeat(5 * 1024 * 1024 + 1),
    }, {
      lookup: async () => {
        lookupCalled = true;
        return [{ address: '8.8.8.8', family: 4 }];
      },
    }),
    /request.*limit|request.*large/i,
  );
  assert.equal(lookupCalled, false);
});

test('safeFetch uses the validated DNS address for the actual socket connection', async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    res.end('pinned');
  });
  const port = await listen(server);
  let resolutionCalls = 0;
  try {
    const response = await safeFetch(`http://pin-test.invalid:${port}/`, {}, {
      lookup: async () => {
        resolutionCalls += 1;
        return [
          { address: '127.0.0.1', family: 4 },
          { address: '127.0.0.2', family: 4 },
        ];
      },
    });
    assert.equal(await response.text(), 'pinned');
    assert.equal(resolutionCalls, 1);
    assert.equal(requests, 1);
  } finally {
    await close(server);
  }
});

function loadIsolatedProviders(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openeazyq-palner-providers-'));
  for (const file of ['providers.js', 'safe_http.js', 'secure_storage.js']) {
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
  }
  fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(root, 'node_modules'), 'dir');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return require(path.join(root, 'providers.js'));
}

function addTestProvider(providers, name) {
  return providers.addProvider({
    name,
    type: 'openai',
    baseURL: 'https://api.example.com/v1',
    apiKey: 'test-key',
    model: 'test-model',
    enabled: true,
  });
}

test('provider API quarantines temporary HTTP failures for five minutes', (t) => {
  const providers = loadIsolatedProviders(t);
  const added = addTestProvider(providers, 'Temporary failure');
  const startedAt = Date.now();
  const error = Object.assign(new Error('HTTP 503: upstream unavailable'), { status: 503 });

  assert.equal(providers.recordProviderFailure(added.id, error), true);
  const saved = providers.getProvider(added.id);
  assert.equal(saved.status, 'quarantined');
  assert.ok(saved.disabledUntil >= startedAt + 5 * 60 * 1000);
  assert.ok(saved.disabledUntil <= startedAt + 5 * 60 * 1000 + 1000);
  assert.equal(providers.getActiveProviders().some((item) => item.id === added.id), false);
});

test('provider API does not quarantine permanent HTTP or SSRF/config failures', (t) => {
  const providers = loadIsolatedProviders(t);
  const added = addTestProvider(providers, 'Permanent failure');

  providers.recordProviderFailure(added.id, Object.assign(new Error('HTTP 401: unauthorized'), { status: 401 }));
  let saved = providers.getProvider(added.id);
  assert.equal(saved.status, 'active');
  assert.equal(saved.disabledUntil, 0);
  assert.equal(providers.getActiveProviders().some((item) => item.id === added.id), true);

  const blocked = Object.assign(new Error('SSRF blocked'), { code: 'ERR_SSRF_BLOCKED' });
  providers.recordProviderFailure(added.id, blocked);
  saved = providers.getProvider(added.id);
  assert.equal(saved.status, 'active');
  assert.equal(saved.disabledUntil, 0);
});

test('provider URL validation requires explicit private-host opt-in even in test mode', (t) => {
  const providers = loadIsolatedProviders(t);
  const previousPrivateOptIn = process.env.ALLOW_PRIVATE_AI_HOSTS;
  delete process.env.ALLOW_PRIVATE_AI_HOSTS;
  try {
    assert.equal(process.env.NODE_ENV, 'test');
    assert.throws(() => providers.validateBaseURL('http://127.0.0.1/v1'), /localhost|IP privat|SSRF/i);
  } finally {
    if (previousPrivateOptIn === undefined) delete process.env.ALLOW_PRIVATE_AI_HOSTS;
    else process.env.ALLOW_PRIVATE_AI_HOSTS = previousPrivateOptIn;
  }
});

test('provider loader refuses to reseed over a dangling providers.json symlink', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openeazyq-palner-symlink-'));
  fs.mkdirSync(path.join(root, 'data'));
  const linkPath = path.join(root, 'data', 'providers.json');
  fs.symlinkSync(path.join(root, 'missing.json'), linkPath);
  for (const file of ['providers.js', 'safe_http.js', 'secure_storage.js']) {
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
  }
  fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(root, 'node_modules'), 'dir');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.throws(() => require(path.join(root, 'providers.js')), /symlink|non-regular|providers\.json/i);
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
});

test('provider probes validate success schemas and do not quarantine authentication errors', async (t) => {
  const providers = loadIsolatedProviders(t);
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      if (req.headers.authorization === 'Bearer bad-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid API key bad-key' } }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('null');
      }
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const port = await listen(server);
  try {
    const invalidShape = providers.addProvider({
      name: 'Invalid shape', type: 'openai', baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'valid-key', model: 'm1',
    });
    const shapeResult = await providers.probeProvider(invalidShape.id);
    assert.equal(shapeResult.success, false);
    assert.match(shapeResult.error, /invalid model response shape/i);
    assert.equal(providers.getProvider(invalidShape.id).status, 'quarantined');
    assert.ok(providers.getProvider(invalidShape.id).disabledUntil > Date.now());

    const invalidKey = providers.addProvider({
      name: 'Unauthorized', type: 'openai', baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'bad-key', model: 'm1',
    });
    const authResult = await providers.probeProvider(invalidKey.id);
    assert.equal(authResult.success, false);
    assert.match(authResult.error, /HTTP 401/);
    assert.doesNotMatch(authResult.error, /bad-key/);
    assert.equal(providers.getProvider(invalidKey.id).status, 'active');
    assert.equal(providers.getProvider(invalidKey.id).disabledUntil, 0);
  } finally {
    await close(server);
  }
});
