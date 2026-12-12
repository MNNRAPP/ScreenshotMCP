import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';

export const BLOCKED_HEADER = 'x-screenshot-mcp-blocked';

const blockedV4 = new net.BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]) {
  blockedV4.addSubnet(prefix, bits, 'ipv4');
}

const blockedV6 = new net.BlockList();
for (const [prefix, bits] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8]
]) {
  blockedV6.addSubnet(prefix, bits, 'ipv6');
}

function expandIPv6(address) {
  let text = address.toLowerCase();
  const v4Tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const octets = v4Tail[1].split('.').map(Number);
    text = text.slice(0, -v4Tail[1].length) +
      ((octets[0] << 8) | octets[1]).toString(16) + ':' + ((octets[2] << 8) | octets[3]).toString(16);
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const fill = tail === null ? [] : new Array(8 - headParts.length - tailParts.length).fill('0');
  return [...headParts, ...fill, ...tailParts].map((part) => parseInt(part, 16));
}

function embeddedIPv4(groups) {
  const v4 = (hi, lo) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  const zeros = (from, to) => groups.slice(from, to).every((group) => group === 0);
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d).
  if (zeros(0, 5) && (groups[5] === 0xffff || groups[5] === 0)) {
    return v4(groups[6], groups[7]);
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b && zeros(2, 6)) {
    return v4(groups[6], groups[7]);
  }
  // 6to4 (2002:a.b.c.d::/48)
  if (groups[0] === 0x2002) {
    return v4(groups[1], groups[2]);
  }
  return null;
}

export function isBlockedAddress(address) {
  const bare = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = net.isIP(bare);
  if (family === 4) {
    return blockedV4.check(bare, 'ipv4') || bare === '255.255.255.255';
  }
  if (family === 6) {
    if (blockedV6.check(bare, 'ipv6')) {
      return true;
    }
    const v4 = embeddedIPv4(expandIPv6(bare));
    return v4 !== null && isBlockedAddress(v4);
  }
  return true;
}

export function isBlockedHostname(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (net.isIP(bare)) {
    return isBlockedAddress(bare);
  }
  return bare === 'localhost' || bare.endsWith('.localhost');
}

// Resolves once and returns the single address the connection must use, so the
// check and the connect cannot see different DNS answers.
export async function resolveAllowedAddress(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(bare)) {
    throw new Error(`Blocked address: ${hostname}`);
  }
  const records = net.isIP(bare)
    ? [{ address: bare, family: net.isIP(bare) }]
    : await dns.lookup(bare, { all: true, verbatim: true });
  if (records.length === 0 || records.some((record) => isBlockedAddress(record.address))) {
    throw new Error(`Blocked address: ${hostname}`);
  }
  return records[0];
}

const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

function stripHopByHop(headers) {
  const connectionTokens = String(headers.connection || '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP.has(lower) && !connectionTokens.includes(lower)) {
      result[name] = value;
    }
  }
  return result;
}

function parseAuthority(authority) {
  const match = authority.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
  if (!match) {
    return null;
  }
  const port = Number(match[2]);
  if (port < 1 || port > 65535) {
    return null;
  }
  return { hostname: match[1].replace(/^\[|\]$/g, ''), port };
}

function rejectRequest(res, reason) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', [BLOCKED_HEADER]: '1' });
  res.end(reason);
}

async function handleHttp(req, res) {
  let target;
  try {
    target = new URL(req.url);
  } catch {
    rejectRequest(res, 'Invalid request URL');
    return;
  }
  if (target.protocol !== 'http:') {
    rejectRequest(res, 'Unsupported protocol');
    return;
  }

  let record;
  try {
    record = await resolveAllowedAddress(target.hostname);
  } catch (error) {
    rejectRequest(res, error.message);
    return;
  }

  const upstream = http.request({
    host: record.address,
    family: record.family,
    port: target.port || 80,
    method: req.method,
    path: target.pathname + target.search,
    headers: { ...stripHopByHop(req.headers), host: target.host },
    agent: false
  });

  upstream.on('response', (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode, upstreamRes.statusMessage, stripHopByHop(upstreamRes.headers));
    upstreamRes.pipe(res);
  });
  upstream.on('error', () => {
    if (res.headersSent) {
      res.destroy();
    } else {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Upstream connection failed');
    }
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

async function handleConnect(req, clientSocket, head) {
  clientSocket.on('error', () => clientSocket.destroy());
  const authority = parseAuthority(req.url);
  let record;
  try {
    if (!authority) {
      throw new Error('Invalid CONNECT target');
    }
    record = await resolveAllowedAddress(authority.hostname);
  } catch {
    clientSocket.end(`HTTP/1.1 403 Forbidden\r\n${BLOCKED_HEADER}: 1\r\n\r\n`);
    return;
  }

  const upstream = net.connect({ host: record.address, family: record.family, port: authority.port });
  upstream.once('connect', () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) {
      upstream.write(head);
    }
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => {
    if (upstream.connecting) {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    } else {
      clientSocket.destroy();
    }
  });
  clientSocket.on('close', () => upstream.destroy());
}

// Forward proxy the browser is forced through. Every request, redirect hop and
// subresource is resolved here and connected to the checked address only.
export async function startEgressProxy() {
  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => res.destroy());
  });
  server.on('connect', (req, socket, head) => {
    handleConnect(req, socket, head).catch(() => socket.destroy());
  });
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    })
  };
}
