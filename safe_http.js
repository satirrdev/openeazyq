const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');

const DEFAULT_TIMEOUT_MS = 90000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TIMEOUT_MS = 120000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024;

function ipv4ToInt(address) {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value * 256) + octet;
  }
  return value >>> 0;
}

function ipv4InCidr(value, network, prefix) {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (network & mask);
}

const NON_PUBLIC_IPV4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([network, prefix]) => [ipv4ToInt(network), prefix]);

function ipv6ToBigInt(address) {
  let source = String(address).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (source.includes('.')) {
    const colon = source.lastIndexOf(':');
    const ipv4 = ipv4ToInt(source.slice(colon + 1));
    if (ipv4 === null) return null;
    const high = ((ipv4 >>> 16) & 0xffff).toString(16);
    const low = (ipv4 & 0xffff).toString(16);
    source = `${source.slice(0, colon + 1)}${high}:${low}`;
  }
  if ((source.match(/::/g) || []).length > 1) return null;
  const split = source.split('::');
  const head = split[0] ? split[0].split(':') : [];
  const tail = split.length === 2 && split[1] ? split[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (split.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...Array(missing).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return groups.reduce((acc, part) => (acc << 16n) | BigInt(parseInt(part, 16)), 0n);
}

function ipv6InCidr(value, network, prefix) {
  const shift = 128n - BigInt(prefix);
  return (value >> shift) === (network >> shift);
}

function isPublicAddress(address) {
  const family = net.isIP(String(address).replace(/^\[|\]$/g, '').split('%')[0]);
  if (family === 4) {
    const value = ipv4ToInt(String(address));
    return value !== null && !NON_PUBLIC_IPV4.some(([network, prefix]) => ipv4InCidr(value, network, prefix));
  }
  if (family !== 6) return false;

  const value = ipv6ToBigInt(address);
  if (value === null) return false;
  const ipv4MappedPrefix = value >> 32n;
  if (ipv4MappedPrefix === 0xffffn) {
    const low = Number(value & 0xffffffffn);
    const embedded = `${(low >>> 24) & 255}.${(low >>> 16) & 255}.${(low >>> 8) & 255}.${low & 255}`;
    return isPublicAddress(embedded);
  }

  // Allow only global-unicast 2000::/3, then exclude special-purpose/documentation ranges.
  if ((value >> 125n) !== 1n) return false;
  const blockedV6 = [
    ['2001:db8::', 32], // documentation
    ['2001::', 23], // IETF protocol assignments, including Teredo
    ['2002::', 16], // 6to4 transition addresses
  ];
  for (const [network, prefix] of blockedV6) {
    const parsed = ipv6ToBigInt(network);
    if (parsed !== null && ipv6InCidr(value, parsed, prefix)) return false;
  }
  return true;
}

function shouldBlockHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return !host || host === 'localhost' || host.endsWith('.localhost') ||
    host === 'metadata' || host === 'instance-data' ||
    host === 'metadata.google.internal' || host.endsWith('.metadata.google.internal') ||
    host.endsWith('.local') || host.endsWith('.internal') ||
    host.endsWith('.nip.io') || host.endsWith('.sslip.io');
}

function getHeaders(inputHeaders, initHeaders) {
  const headers = new Headers(inputHeaders || undefined);
  if (initHeaders) {
    new Headers(initHeaders).forEach((value, key) => headers.set(key, value));
  }
  const result = {};
  headers.forEach((value, key) => { result[key] = value; });
  return result;
}

function safeError(message, code, cause) {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause });
  error.code = code;
  return error;
}

async function readBoundedRequestBody(stream, maxBytes, setReader) {
  const reader = stream.getReader();
  setReader(reader);
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      size += chunk.length;
      if (size > maxBytes) throw safeError(`Request exceeds safe transport limit (${maxBytes} bytes)`, 'ERR_REQUEST_TOO_LARGE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally {
    setReader(null);
    try { reader.releaseLock(); } catch (_) {}
  }
}

async function safeFetch(input, init = {}, options = {}) {
  const sourceRequest = typeof Request !== 'undefined' && input instanceof Request ? input : null;
  const rawUrl = sourceRequest ? sourceRequest.url : String(input);
  let url;
  try {
    url = new URL(rawUrl);
  } catch (_) {
    throw safeError('Request URL is invalid', 'ERR_SAFE_HTTP_URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw safeError('Only HTTP and HTTPS URLs are allowed', 'ERR_SAFE_HTTP_PROTOCOL');
  }
  if (url.username || url.password) throw safeError('URL credentials are not allowed', 'ERR_SAFE_HTTP_URL_CREDENTIALS');

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const method = String(init.method || sourceRequest?.method || 'GET').toUpperCase();
  const headers = getHeaders(sourceRequest?.headers, init.headers);
  // Avoid compressed payloads so the byte limit also bounds the bytes consumed by callers.
  headers['accept-encoding'] = 'identity';
  let body = init.body;
  const readSourceBody = body === undefined && Boolean(sourceRequest?.body);
  if (body && typeof body.pipe === 'function') {
    throw safeError('Streaming request bodies are not supported by the safe transport', 'ERR_SAFE_HTTP_REQUEST_BODY');
  }
  if (body instanceof ArrayBuffer) body = Buffer.from(body);
  if (ArrayBuffer.isView(body) && !Buffer.isBuffer(body)) {
    body = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body !== null && body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    throw safeError('Unsupported request body type', 'ERR_SAFE_HTTP_REQUEST_BODY');
  }
  if (!readSourceBody && body !== null && body !== undefined && Buffer.byteLength(body) > MAX_REQUEST_BODY_BYTES) {
    throw safeError(`Request exceeds safe transport limit (${MAX_REQUEST_BODY_BYTES} bytes)`, 'ERR_REQUEST_TOO_LARGE');
  }

  const lookup = options.lookup || dns.lookup.bind(dns);
  const timeoutMs = Number.isFinite(init.timeoutMs)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(1, init.timeoutMs))
    : DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = Number.isFinite(init.maxResponseBytes)
    ? Math.min(MAX_RESPONSE_BYTES, Math.max(0, init.maxResponseBytes))
    : DEFAULT_MAX_RESPONSE_BYTES;
  const signal = init.signal || sourceRequest?.signal;

  return new Promise((resolve, reject) => {
    let settled = false;
    let request = null;
    let response = null;
    let bodyReader = null;
    let timer = null;
    let rejectAbort;
    const abortGate = new Promise((_, rejectGate) => { rejectAbort = rejectGate; });
    abortGate.catch(() => {});
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (bodyReader) bodyReader.cancel(error).catch(() => {});
      if (response && !response.destroyed) response.destroy();
      if (request && !request.destroyed) request.destroy();
      const safeFailure = error instanceof Error ? error : new Error(String(error));
      rejectAbort(safeFailure);
      reject(safeFailure);
    };
    const onAbort = () => {
      const reason = signal && signal.reason;
      const timedOut = reason && (reason.name === 'TimeoutError' || /timed?\s*out|timeout/i.test(reason.message || ''));
      fail(safeError(timedOut ? 'Request timed out' : 'Request aborted', timedOut ? 'ETIMEDOUT' : 'ABORT_ERR', reason));
    };

    timer = setTimeout(() => fail(safeError(`Request timed out after ${timeoutMs}ms`, 'ETIMEDOUT')), timeoutMs);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const raceAbort = (promise) => Promise.race([Promise.resolve(promise), abortGate]);
    const run = async () => {
      let requestBody = body;
      if (readSourceBody) {
        requestBody = await raceAbort(readBoundedRequestBody(sourceRequest.body, MAX_REQUEST_BODY_BYTES, (reader) => { bodyReader = reader; }));
      }
      if (settled) return;

      let records;
      try {
        records = await raceAbort(Promise.resolve().then(() => lookup(hostname, { all: true, verbatim: true })));
      } catch (error) {
        if (settled) return;
        if (error && error.code === 'ETIMEDOUT') throw error;
        throw safeError(`DNS resolution failed for ${hostname}`, 'ERR_DNS_RESOLUTION', error);
      }
      if (!Array.isArray(records)) records = [records];
      records = records
        .filter((record) => record && record.address && net.isIP(record.address))
        .map((record) => ({ address: record.address, family: record.family || net.isIP(record.address) }));
      if (!records.length) throw safeError(`DNS resolution returned no usable addresses for ${hostname}`, 'ERR_DNS_RESOLUTION');

      const allowPrivate = process.env.ALLOW_PRIVATE_AI_HOSTS === 'true';
      if (!allowPrivate && shouldBlockHostname(hostname)) {
        throw safeError('SSRF blocked: host is local, metadata, or a private service hostname', 'ERR_SSRF_BLOCKED');
      }
      if (!allowPrivate) {
        const unsafe = records.find((record) => !isPublicAddress(record.address));
        if (unsafe) throw safeError(`SSRF blocked: ${hostname} resolves to a non-public IP`, 'ERR_SSRF_BLOCKED');
      }

      const selected = records[0];
      const transport = url.protocol === 'https:' ? https : http;
      request = transport.request({
        protocol: url.protocol,
        hostname,
        port: url.port || undefined,
        method,
        path: `${url.pathname || '/'}${url.search}`,
        headers,
        lookup: (_host, lookupOptions, callback) => {
          const family = selected.family || net.isIP(selected.address);
          if (lookupOptions && lookupOptions.all) callback(null, [{ address: selected.address, family }]);
          else callback(null, selected.address, family);
        },
      }, (incomingResponse) => {
        response = incomingResponse;
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400) {
          fail(safeError(`Redirects are not allowed by the safe HTTP transport (HTTP ${status})`, 'ERR_REDIRECT_BLOCKED'));
          return;
        }
        const contentEncoding = String(response.headers['content-encoding'] || 'identity').toLowerCase();
        if (contentEncoding !== 'identity') {
          fail(safeError('Compressed responses are not supported by the safe HTTP transport', 'ERR_UNSUPPORTED_CONTENT_ENCODING'));
          return;
        }
        const declaredLength = Number(response.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
          fail(safeError(`Response exceeds safe transport limit (${maxResponseBytes} bytes)`, 'ERR_RESPONSE_TOO_LARGE'));
          return;
        }
        let received = 0;
        const chunks = [];
        response.on('data', (chunk) => {
          received += chunk.length;
          if (received > maxResponseBytes) {
            fail(safeError(`Response exceeds safe transport limit (${maxResponseBytes} bytes)`, 'ERR_RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('aborted', () => fail(safeError('Response ended before the body was complete', 'ECONNRESET')));
        response.on('error', fail);
        response.on('end', () => {
          if (settled) return;
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(response.headers)) {
            if (value === undefined) continue;
            responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : String(value));
          }
          const responseBody = (status === 204 || status === 304) ? null : Buffer.concat(chunks, received);
          let result;
          try {
            result = new Response(responseBody, { status, statusText: response.statusMessage, headers: responseHeaders });
          } catch (error) {
            fail(safeError('Provider returned an unsupported HTTP response status', 'ERR_SAFE_HTTP_RESPONSE', error));
            return;
          }
          settled = true;
          cleanup();
          resolve(result);
        });
      });

      request.on('error', fail);
      if (requestBody !== null && requestBody !== undefined) request.write(requestBody);
      request.end();
    };
    run().catch(fail);
  });
}

module.exports = {
  safeFetch,
  isPublicAddress,
  shouldBlockHostname,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MAX_REQUEST_BODY_BYTES,
};
