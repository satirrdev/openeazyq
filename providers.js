require('dotenv').config();

const path = require('path');
const { safeFetch, isPublicAddress } = require('./safe_http');
const { ensureSecureDirectory, atomicWriteFile, readJsonFile, pathExists } = require('./secure_storage');

const DATA_DIR = path.join(__dirname, 'data');
const PROVIDERS_FILE = path.join(DATA_DIR, 'providers.json');
const PROBE_TIMEOUT_MS = 10000;
const PROBE_MAX_RESPONSE_BYTES = 32768;
const PROVIDER_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

function parseIPv4(str) {
  if (!/^[\d.xa-fA-F]+$/.test(str)) return null;
  const parts = str.split('.');
  if (parts.length > 4 || parts.length < 1) return null;
  if (parts.some((p) => p.length === 0)) return null;
  const vals = [];
  for (const p of parts) {
    let v;
    if (/^0x[0-9a-f]+$/i.test(p)) v = parseInt(p, 16);
    else if (/^0[0-7]+$/.test(p)) v = parseInt(p, 8);
    else if (/^\d+$/.test(p)) v = parseInt(p, 10);
    else return null;
    if (isNaN(v) || v < 0) return null;
    vals.push(v);
  }
  let ip = 0;
  if (vals.length === 1) {
    if (vals[0] > 0xffffffff) return null;
    ip = vals[0];
  } else if (vals.length === 2) {
    if (vals[0] > 0xff || vals[1] > 0xffffff || vals[0] < 0) return null;
    ip = (vals[0] << 24) | vals[1];
  } else if (vals.length === 3) {
    if (vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xffff || vals[0] < 0 || vals[1] < 0) return null;
    ip = (vals[0] << 24) | (vals[1] << 16) | vals[2];
  } else if (vals.length === 4) {
    if (vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xff || vals[3] > 0xff) return null;
    ip = (vals[0] << 24) | (vals[1] << 16) | (vals[2] << 8) | vals[3];
  }
  return ip >>> 0;
}

function isPrivateIPv4(u) {
  if (typeof u !== 'number' || isNaN(u)) return false;
  if ((u >>> 24) === 0) return true; // 0.0.0.0/8
  if ((u >>> 24) === 10) return true; // 10.0.0.0/8
  if ((u >>> 24) === 127) return true; // 127.0.0.0/8
  if ((u >>> 20) === 0xac1) return true; // 172.16.0.0/12
  if ((u >>> 16) === 0xc0a8) return true; // 192.168.0.0/16
  if ((u >>> 16) === 0xa9fe) return true; // 169.254.0.0/16
  if ((u >>> 22) === 401) return true; // 100.64.0.0/10
  if (u === 0xffffffff) return true; // 255.255.255.255
  return false;
}

function isPrivateIPv6(str) {
  let s = str.replace(/^\[|\]$/g, '').trim().toLowerCase();
  let ipv4Part = null;
  if (s.includes('.')) {
    const lastColon = s.lastIndexOf(':');
    if (lastColon === -1) return false;
    ipv4Part = s.slice(lastColon + 1);
    s = s.slice(0, lastColon) + ':0:0';
  }
  const doubleColon = s.indexOf('::');
  let words = [];
  if (doubleColon !== -1) {
    const left = s.slice(0, doubleColon);
    const right = s.slice(doubleColon + 2);
    const head = left ? left.split(':').map((x) => parseInt(x, 16)) : [];
    const tail = right ? right.split(':').map((x) => parseInt(x, 16)) : [];
    if (head.some(isNaN) || tail.some(isNaN)) return false;
    const missing = 8 - (head.length + tail.length);
    if (missing < 0) return false;
    words = [...head, ...Array(missing).fill(0), ...tail];
  } else {
    words = s.split(':').map((x) => parseInt(x, 16));
    if (words.length !== 8 || words.some(isNaN)) return false;
  }
  if (words.every((w) => w === 0)) return true;
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true;
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  if (!isPublicAddress(str)) return true;
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) {
    let ip4Int = null;
    if (ipv4Part) {
      ip4Int = parseIPv4(ipv4Part);
    } else {
      ip4Int = (((words[6] || 0) << 16) | (words[7] || 0)) >>> 0;
    }
    if (ip4Int !== null && isPrivateIPv4(ip4Int)) return true;
  }
  return false;
}

function isPrivateOrLoopbackHost(hostname) {
  if (!hostname || typeof hostname !== 'string') return true;
  let h = hostname.trim().toLowerCase();
  if (h.startsWith('[') && h.includes(']')) {
    h = h.slice(1, h.indexOf(']'));
  } else if (/^[^:]+:\d+$/.test(h)) {
    h = h.split(':')[0];
  }
  h = h.replace(/\.+$/, '');

  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'metadata.google.internal' || h.endsWith('.metadata.google.internal')) return true;
  if (h === 'metadata' || h === 'instance-data') return true;
  if (h === '0.0.0.0') return true;
  if (h.endsWith('.nip.io') || h.endsWith('.sslip.io') || h.endsWith('.local') || h.endsWith('.internal')) return true;

  const ip4 = parseIPv4(h);
  if (ip4 !== null) {
    return isPrivateIPv4(ip4) || !isPublicAddress(h);
  }

  return isPrivateIPv6(h) || (require('net').isIP(h) === 6 && !isPublicAddress(h));
}

function validateBaseURL(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Field baseURL wajib diisi');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    throw new Error('Format baseURL tidak valid: bukan URL yang benar');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Protokol baseURL harus http: atau https:');
  }

  const bypass = process.env.ALLOW_PRIVATE_AI_HOSTS === 'true';
  if (!bypass && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('BaseURL tidak boleh mengarah ke localhost atau IP privat (SSRF protection)');
  }

  return rawUrl.trim();
}

function ensureDataDir() {
  ensureSecureDirectory(DATA_DIR);
}

function seedDefaultProviders() {
  return [
    {
      id: 'provider_primary',
      name: 'Primary AI',
      type: 'openai',
      baseURL: process.env.AI_BASE_URL || 'https://tokenharbor.ai/v1',
      apiKey: process.env.AI_API_KEY || '',
      model: process.env.AI_MODEL_NAME || 'deepseek-v4.1-flash:free',
      supportsVision: true,
      enabled: true,
      status: 'active',
      lastChecked: 0,
      lastLatencyMs: 0,
      lastError: null,
      disabledUntil: 0,
    },
    {
      id: 'provider_fallback',
      name: 'Fallback AI',
      type: 'openai',
      baseURL: process.env.AI_BASE_URL || 'https://tokenharbor.ai/v1',
      apiKey: process.env.AI_API_KEY || '',
      model: process.env.AI_FALLBACK_MODEL_NAME || 'mimo-v2.6-flash:free',
      supportsVision: false,
      enabled: true,
      status: 'active',
      lastChecked: 0,
      lastLatencyMs: 0,
      lastError: null,
      disabledUntil: 0,
    },
  ];
}

function loadProviders() {
  ensureDataDir();
  if (pathExists(PROVIDERS_FILE)) {
    const data = readJsonFile(PROVIDERS_FILE);
    if (!Array.isArray(data)) throw new Error('Corrupt providers.json; refusing to reseed provider configuration');
    return data;
  }

  const defaultList = seedDefaultProviders();
  atomicWriteFile(PROVIDERS_FILE, JSON.stringify(defaultList, null, 2));
  return defaultList;
}

let providers = loadProviders();

function saveProviders() {
  ensureDataDir();
  atomicWriteFile(PROVIDERS_FILE, JSON.stringify(providers, null, 2));
}

function getProviders() {
  return providers.map((p) => ({ ...p }));
}

function getProvider(id) {
  const found = providers.find((p) => p.id === id);
  return found ? { ...found } : null;
}

function getActiveProviders(options = {}) {
  const now = Date.now();
  return providers
    .filter((p) => {
      if (!p.enabled) return false;
      if (typeof p.disabledUntil === 'number' && p.disabledUntil > now) return false;
      if (options.visionRequired && !p.supportsVision) return false;
      return true;
    })
    .map((p) => ({ ...p }));
}

function addProvider(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Data provider harus berupa objek');
  }
  if (!data.name || typeof data.name !== 'string' || !data.name.trim()) {
    throw new Error('Field name wajib diisi');
  }
  if (!data.type || typeof data.type !== 'string' || !['openai', 'anthropic'].includes(data.type.trim().toLowerCase())) {
    throw new Error('Field type wajib diisi (openai atau anthropic)');
  }
  if (!data.baseURL || typeof data.baseURL !== 'string' || !data.baseURL.trim()) {
    throw new Error('Field baseURL wajib diisi');
  }
  if (!data.model || typeof data.model !== 'string' || !data.model.trim()) {
    throw new Error('Field model wajib diisi');
  }
  validateBaseURL(data.baseURL);

  const id = 'p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const newProvider = {
    id,
    name: data.name.trim(),
    type: data.type.trim().toLowerCase(),
    baseURL: data.baseURL.trim(),
    apiKey: typeof data.apiKey === 'string' ? data.apiKey.trim() : '',
    model: data.model.trim(),
    supportsVision: Boolean(data.supportsVision),
    enabled: data.enabled !== undefined ? Boolean(data.enabled) : true,
    status: data.status || 'active',
    lastChecked: typeof data.lastChecked === 'number' ? data.lastChecked : 0,
    lastLatencyMs: typeof data.lastLatencyMs === 'number' ? data.lastLatencyMs : 0,
    lastError: data.lastError || null,
    disabledUntil: typeof data.disabledUntil === 'number' ? data.disabledUntil : 0,
  };

  providers.push(newProvider);
  saveProviders();
  return { ...newProvider };
}

function updateProvider(id, patch) {
  if (!id) {
    throw new Error('Provider ID wajib diisi');
  }
  if (!patch || typeof patch !== 'object') {
    throw new Error('Patch harus berupa objek');
  }

  const provider = providers.find((p) => p.id === id);
  if (!provider) {
    return null;
  }

  if (patch.baseURL !== undefined) {
    validateBaseURL(patch.baseURL);
  }

  for (const [key, val] of Object.entries(patch)) {
    if (key === 'id') continue;
    if (key === 'apiKey') {
      if (typeof val === 'string' && val.trim() !== '') {
        provider.apiKey = val.trim();
      }
      continue;
    }
    provider[key] = val;
  }

  saveProviders();
  return { ...provider };
}

function deleteProvider(id) {
  const index = providers.findIndex((p) => p.id === id);
  if (index === -1) {
    return false;
  }
  providers.splice(index, 1);
  saveProviders();
  return true;
}

function reorderProviders(orderedIds) {
  if (!Array.isArray(orderedIds)) {
    throw new Error('orderedIds harus berupa array of ID');
  }

  const idMap = new Map();
  for (const p of providers) {
    idMap.set(p.id, p);
  }

  const newOrder = [];
  for (const id of orderedIds) {
    if (idMap.has(id)) {
      newOrder.push(idMap.get(id));
      idMap.delete(id);
    }
  }

  for (const p of idMap.values()) {
    newOrder.push(p);
  }

  providers = newOrder;
  saveProviders();
  return providers.map((p) => ({ ...p }));
}

function redactProviderError(provider, error) {
  let message = error && error.message ? error.message : String(error || 'Unknown error');
  if (provider && typeof provider.apiKey === 'string' && provider.apiKey) {
    message = message.split(provider.apiKey).join('[redacted]');
  }
  return message.slice(0, 240);
}

function getErrorStatus(error) {
  let current = error;
  for (let depth = 0; current && depth < 4; depth++, current = current.cause) {
    const status = Number(current.status || current.statusCode);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
    const match = String(current.message || '').match(/\bHTTP\s+(\d{3})\b/i);
    if (match) return Number(match[1]);
  }
  return null;
}

function getErrorCodes(error) {
  const codes = new Set();
  let current = error;
  for (let depth = 0; current && depth < 4; depth++, current = current.cause) {
    if (typeof current.code === 'string') codes.add(current.code.toUpperCase());
  }
  return codes;
}

function isTransientProviderFailure(error) {
  const status = getErrorStatus(error);
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  if (status !== null && status >= 400 && status <= 499) return false;

  let current = error;
  for (let depth = 0; current && depth < 4; depth++, current = current.cause) {
    const name = String(current.name || '').toLowerCase();
    const message = String(current.message || '').toLowerCase();
    if (/tls|certificate|cert_altname|self.signed/.test(`${name} ${message}`)) return false;
  }

  const codes = getErrorCodes(error);
  if (codes.has('ERR_PROVIDER_BAD_RESPONSE')) return true;
  if (codes.has('ERR_SSRF_BLOCKED') || codes.has('ERR_REDIRECT_BLOCKED') ||
      codes.has('ERR_SAFE_HTTP_PROTOCOL') || codes.has('ERR_SAFE_HTTP_URL') ||
      codes.has('ERR_SAFE_HTTP_URL_CREDENTIALS') || codes.has('ERR_REQUEST_TOO_LARGE') ||
      codes.has('ERR_RESPONSE_TOO_LARGE') || codes.has('ERR_UNSUPPORTED_CONTENT_ENCODING') ||
      codes.has('ERR_PROVIDER_CONFIG')) return false;
  if ([
    'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH',
    'ECONNABORTED', 'EPIPE', 'EAI_AGAIN', 'ERR_DNS_TIMEOUT',
  ].some((code) => codes.has(code))) return true;

  current = error;
  for (let depth = 0; current && depth < 4; depth++, current = current.cause) {
    const name = String(current.name || '').toLowerCase();
    const message = String(current.message || '').toLowerCase();
    if (/tls|certificate|cert_altname|self.signed/.test(`${name} ${message}`)) return false;
    if (/timeout|timed out|api connection|networkerror|network error|socket hang up|eai_again|dns lookup failed|connection (reset|refused|lost|closed)|fetch failed/.test(`${name} ${message}`)) {
      return true;
    }
  }
  return false;
}

function recordProviderFailure(id, error) {
  const provider = providers.find((item) => item.id === id);
  if (!provider) return false;
  const now = Date.now();
  provider.lastChecked = now;
  provider.lastError = redactProviderError(provider, error);
  if (isTransientProviderFailure(error)) {
    provider.status = 'quarantined';
    provider.disabledUntil = now + PROVIDER_FAILURE_COOLDOWN_MS;
  } else {
    // Permanent configuration, authentication, policy, and caller errors should
    // be visible without taking an otherwise usable provider out of rotation.
    provider.status = 'active';
    provider.disabledUntil = 0;
  }
  saveProviders();
  return true;
}

function recordProviderSuccess(id) {
  const provider = providers.find((item) => item.id === id);
  if (!provider) return false;
  if (provider.status !== 'active' || provider.disabledUntil || provider.lastError) {
    provider.status = 'active';
    provider.lastChecked = Date.now();
    provider.lastError = null;
    provider.disabledUntil = 0;
    saveProviders();
  }
  return true;
}

async function probeProvider(target) {
  if (!target) {
    throw new Error('Target provider cannot be empty');
  }

  const id = typeof target === 'string' ? target : target.id;
  const inStore = id ? providers.find((p) => p.id === id) : null;
  const p = inStore || (typeof target === 'object' ? target : null);

  if (!p) {
    throw new Error(`Provider ${id || 'unknown'} not found`);
  }

  const cleanBase = String(p.baseURL || '').trim().replace(/\/+$/, '');
  const isAnthropic = String(p.type || '').trim().toLowerCase() === 'anthropic';

  const url = isAnthropic ? `${cleanBase}/messages` : `${cleanBase}/chat/completions`;
  const headers = isAnthropic
    ? {
        'Content-Type': 'application/json',
        'x-api-key': p.apiKey || '',
        'anthropic-version': '2023-06-01',
      }
    : {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${p.apiKey || ''}`,
      };

  const body = isAnthropic
    ? JSON.stringify({
        model: p.model,
        max_tokens: 15,
        messages: [{ role: 'user', content: 'hello' }],
      })
    : JSON.stringify({
        model: p.model,
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 15,
      });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${PROBE_TIMEOUT_MS}ms`));
  }, PROBE_TIMEOUT_MS);

  const startTime = Date.now();
  let latencyMs = 0;

  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxResponseBytes: PROBE_MAX_RESPONSE_BYTES,
    });

    latencyMs = Date.now() - startTime;

    if (!res.ok) {
      const httpError = new Error(`HTTP ${res.status}: Provider request failed`);
      httpError.status = res.status;
      httpError.code = 'ERR_PROVIDER_HTTP';
      throw httpError;
    }

    let payload;
    try {
      payload = await res.json();
    } catch (_) {
      const error = new Error('Provider returned an invalid JSON response');
      error.code = 'ERR_PROVIDER_BAD_RESPONSE';
      throw error;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      const error = new Error('Provider returned an invalid model response shape');
      error.code = 'ERR_PROVIDER_BAD_RESPONSE';
      throw error;
    }
    if (payload.error) {
      const error = new Error('Provider returned an error payload with HTTP success');
      error.code = 'ERR_PROVIDER_BAD_RESPONSE';
      throw error;
    }
    const hasUsableResponse = isAnthropic
      ? Array.isArray(payload.content) && payload.content.some((block) => block && typeof block.text === 'string' && block.text.trim())
      : Array.isArray(payload.choices) && payload.choices.some((choice) => choice && choice.message && typeof choice.message.content === 'string' && choice.message.content.trim());
    if (!hasUsableResponse) {
      const error = new Error('Provider returned HTTP success without a valid model response');
      error.code = 'ERR_PROVIDER_BAD_RESPONSE';
      throw error;
    }

    const now = Date.now();
    p.status = 'active';
    p.lastLatencyMs = latencyMs;
    p.lastChecked = now;
    p.lastError = null;
    p.disabledUntil = 0;

    if (inStore && inStore !== p) {
      inStore.status = 'active';
      inStore.lastLatencyMs = latencyMs;
      inStore.lastChecked = now;
      inStore.lastError = null;
      inStore.disabledUntil = 0;
    }

    if (inStore) {
      saveProviders();
    }

    return { success: true, latencyMs };
  } catch (err) {
    latencyMs = Date.now() - startTime;
    const errorMsg = redactProviderError(p, err);
    const now = Date.now();
    p.lastLatencyMs = latencyMs;
    p.lastChecked = now;
    p.lastError = errorMsg;
    const shouldQuarantine = isTransientProviderFailure(err);
    p.status = shouldQuarantine ? 'quarantined' : 'active';
    p.disabledUntil = shouldQuarantine ? now + PROVIDER_FAILURE_COOLDOWN_MS : 0;

    if (inStore && inStore !== p) {
      inStore.status = p.status;
      inStore.lastLatencyMs = latencyMs;
      inStore.lastChecked = now;
      inStore.lastError = errorMsg;
      inStore.disabledUntil = p.disabledUntil;
    }

    if (inStore) {
      saveProviders();
    }

    return { success: false, error: errorMsg, latencyMs };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function probeAllProviders() {
  const results = [];
  const enabledProviders = providers.filter((p) => p.enabled);
  for (const provider of enabledProviders) {
    try {
      const res = await probeProvider(provider);
      results.push({ id: provider.id, name: provider.name, ...res });
    } catch (err) {
      results.push({
        id: provider.id,
        name: provider.name,
        success: false,
        error: err && err.message ? err.message : 'Unknown error',
        latencyMs: 0,
      });
    }
  }
  return results;
}

let healthSchedulerInterval = null;

function startProviderHealthScheduler() {
  if (healthSchedulerInterval) {
    clearInterval(healthSchedulerInterval);
  }
  healthSchedulerInterval = setInterval(() => {
    probeAllProviders().catch((err) => {
      console.error('Error running hourly provider health check:', err);
    });
  }, 3600000);

  if (typeof healthSchedulerInterval.unref === 'function') {
    healthSchedulerInterval.unref();
  }
  return healthSchedulerInterval;
}

function stopProviderHealthScheduler() {
  if (healthSchedulerInterval) {
    clearInterval(healthSchedulerInterval);
    healthSchedulerInterval = null;
    return true;
  }
  return false;
}

function isHealthSchedulerRunning() {
  return healthSchedulerInterval !== null;
}

function reloadProviders() {
  providers = loadProviders();
  return getProviders();
}

module.exports = {
  DATA_DIR,
  PROVIDERS_FILE,
  isPrivateOrLoopbackHost,
  validateBaseURL,
  getProviders,
  getProvider,
  getActiveProviders,
  addProvider,
  updateProvider,
  deleteProvider,
  reorderProviders,
  probeProvider,
  probeAllProviders,
  startProviderHealthScheduler,
  stopProviderHealthScheduler,
  isHealthSchedulerRunning,
  reloadProviders,
  saveProviders,
  recordProviderFailure,
  recordProviderSuccess,
  isTransientProviderFailure,
  PROVIDER_FAILURE_COOLDOWN_MS,
  PROBE_TIMEOUT_MS,
  PROBE_MAX_RESPONSE_BYTES,
};
