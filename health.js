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

function livenessHandler(_req, res) {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  });
  res.end(JSON.stringify({ status: 'ok' }));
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

module.exports = { healthStatus, countConfiguredProviders, livenessHandler };
