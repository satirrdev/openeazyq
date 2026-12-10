const fs = require('fs');
const path = require('path');

// App version for health payloads and the panel badge, so monitoring
// (and the daily audit) can tell which bundle is actually live instead
// of guessing from restart timing. Read defensively: in the test
// sandbox package.json may be absent, and health must never crash.
function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch (_) {}
  return 'unknown';
}

const APP_VERSION = readAppVersion();

function countConfiguredProviders(providers) {
  if (!Array.isArray(providers)) return 0;
  const supportedTypes = new Set(['openai', 'anthropic']);
  return providers.reduce((count, provider) => {
    if (!provider || typeof provider !== 'object') return count;
    const type = typeof provider.type === 'string' ? provider.type.trim().toLowerCase() : '';
    const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
    return supportedTypes.has(type) && apiKey ? count + 1 : count;
  }, 0);
}

const HEALTH_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

function livenessHandler(req, res) {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch (_) {}
  if (pathname === '/health' || pathname === '/') {
    res.writeHead(200, HEALTH_HEADERS);
    res.end(JSON.stringify({ status: 'ok', version: APP_VERSION }));
    return;
  }
  // Unknown paths get a real 404, not a masked 200: probes for
  // /data/users.json or /.env must not look like a healthy route, and
  // monitoring must be able to tell routes apart.
  res.writeHead(404, HEALTH_HEADERS);
  res.end(JSON.stringify({ status: 'not_found', version: APP_VERSION }));
}

function healthStatus({ botReady = false, activeProviderCount = 0 } = {}) {
  const providerCount = Number.isFinite(activeProviderCount) ? Math.max(0, activeProviderCount) : 0;
  const ready = Boolean(botReady) && providerCount > 0;
  return {
    httpStatus: ready ? 200 : 503,
    status: ready ? 'ok' : 'unavailable',
    botReady: Boolean(botReady),
    activeProviderCount: providerCount,
  };
}

module.exports = { APP_VERSION, healthStatus, countConfiguredProviders, livenessHandler };
