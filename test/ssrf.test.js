import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { ScreenshotCapture } from '../src/screenshot.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fast = {
  standardDelay: false,
  waitUntil: 'domcontentloaded',
  viewport: { width: 800, height: 600 },
};

const HOST_LINES = [
  '127.0.0.1 ssrf-loopback.test',
  '169.254.169.254 ssrf-metadata.test',
];

const servers = new Map();
let capture;
let originalHosts;
let httpsConnections = 0;

function ensureAddress(address, ipv6 = false) {
  const args = ipv6
    ? ['ip', '-6', 'addr', 'add', `${address}/128`, 'dev', 'lo']
    : ['ip', 'addr', 'add', `${address}/32`, 'dev', 'lo'];
  try {
    execFileSync('sudo', ['-n', ...args], { stdio: 'ignore' });
  } catch {
    // The address is already assigned.
  }
}

function writeAsRoot(path, contents) {
  execFileSync('sudo', ['-n', 'tee', path], { input: contents, stdio: ['pipe', 'ignore', 'pipe'] });
}

function listen(id, host, handler) {
  const server = createServer((req, res) => {
    const record = servers.get(id);
    record.hits += 1;
    handler(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const port = server.address().port;
      servers.set(id, { server, host, port, hits: 0 });
      resolve(port);
    });
  });
}

function html(title) {
  return `<!doctype html><html><head><title>${title}</title></head><body><h1 id="m">${title}</h1></body></html>`;
}

function sendHtml(res, title) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html(title));
}

function urlFor(host, port, path = '/') {
  const formatted = host.includes(':') ? `[${host}]` : host;
  return `http://${formatted}:${port}${path}`;
}

function hits(id) {
  return servers.get(id).hits;
}

async function assertBlocked(label, ids, fn) {
  const before = Object.fromEntries(ids.map((id) => [id, hits(id)]));
  let result;
  let rejected = false;
  try {
    result = await fn();
  } catch {
    rejected = true;
  }
  const after = Object.fromEntries(ids.map((id) => [id, hits(id)]));
  assert.deepEqual(after, before, `${label}: a blocked address received a request`);
  assert.equal(rejected, true, `${label}: capture succeeded (${result?.metadata?.title || 'image'})`);
}

async function assertNoContact(label, ids, fn) {
  const before = Object.fromEntries(ids.map((id) => [id, hits(id)]));
  await fn();
  const after = Object.fromEntries(ids.map((id) => [id, hits(id)]));
  assert.deepEqual(after, before, `${label}: a blocked address received a request`);
}

describe('screenshot URL fetch', { concurrency: false, timeout: 180000 }, () => {
  before(async () => {
    for (const address of ['10.66.66.10', '172.16.66.10', '192.168.66.10', '169.254.169.254', '169.254.66.10', '192.0.2.1']) {
      ensureAddress(address);
    }
    ensureAddress('fc00::66', true);

    originalHosts = readFileSync('/etc/hosts', 'utf8');
    const hosts = HOST_LINES.reduce((text, line) => (text.includes(line) ? text : `${text.trimEnd()}\n${line}\n`), originalHosts);
    if (hosts !== originalHosts) {
      writeAsRoot('/etc/hosts', hosts);
    }

    await listen('loop', '127.0.0.1', (_req, res) => sendHtml(res, 'LOOPBACK'));
    await listen('loop2', '127.0.0.2', (_req, res) => sendHtml(res, 'LOOPBACK2'));
    await listen('rfc10', '10.66.66.10', (_req, res) => sendHtml(res, 'RFC10'));
    await listen('rfc172', '172.16.66.10', (_req, res) => sendHtml(res, 'RFC172'));
    await listen('rfc192', '192.168.66.10', (_req, res) => sendHtml(res, 'RFC192'));
    await listen('meta', '169.254.169.254', (_req, res) => sendHtml(res, 'METADATA'));
    await listen('link', '169.254.66.10', (_req, res) => sendHtml(res, 'LINKLOCAL'));
    await listen('v6', '::1', (_req, res) => sendHtml(res, 'V6LOOP'));
    await listen('ula', 'fc00::66', (_req, res) => sendHtml(res, 'ULA'));

    const publicPortHolder = { port: 0 };
    await listen('public', '192.0.2.1', (req, res) => {
      const port = publicPortHolder.port;
      const loopPort = servers.get('loop').port;
      const metaPort = servers.get('meta').port;
      if (req.url === '/to-loop') {
        res.writeHead(302, { location: `http://127.0.0.1:${loopPort}/secret` });
        res.end();
        return;
      }
      if (req.url === '/to-meta') {
        res.writeHead(301, { location: `http://169.254.169.254:${metaPort}/latest/meta-data/` });
        res.end();
        return;
      }
      if (req.url === '/hop') {
        res.writeHead(302, { location: `http://192.0.2.1:${port}/to-loop` });
        res.end();
        return;
      }
      if (req.url === '/to-name') {
        res.writeHead(302, { location: `http://ssrf-loopback.test:${loopPort}/named` });
        res.end();
        return;
      }
      if (req.url === '/iframe') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>FRAMEPARENT</title></head><body style="width:400px;height:200px"><h1 id="m">FRAMEPARENT</h1><iframe src="http://127.0.0.1:${loopPort}/framed" width="200" height="100"></iframe></body></html>`);
        return;
      }
      if (req.url === '/rebind') {
        sendHtml(res, 'PUBLIC_REBIND');
        return;
      }
      sendHtml(res, 'ALLOWED_PAGE');
    });
    publicPortHolder.port = servers.get('public').port;

    const certDir = mkdtempSync(join(tmpdir(), 'ssrf-cert-'));
    const keyPath = join(certDir, 'key.pem');
    const certPath = join(certDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
    ], { stdio: 'ignore' });
    const httpsServer = createHttpsServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (_req, res) => sendHtml(res, 'HTTPS_LOOP'),
    );
    rmSync(certDir, { recursive: true, force: true });
    httpsServer.on('connection', () => {
      httpsConnections += 1;
    });
    await new Promise((resolve, reject) => {
      httpsServer.once('error', reject);
      httpsServer.listen(0, '127.0.0.1', resolve);
    });
    servers.set('https', { server: httpsServer, host: '127.0.0.1', port: httpsServer.address().port, hits: 0 });

    capture = new ScreenshotCapture({ timeout: 10000 });
  });

  after(async () => {
    if (capture) {
      await capture.close();
    }
    if (mcpClient) {
      await mcpClient.close();
      mcpClient = null;
    }
    if (originalHosts !== undefined) {
      writeAsRoot('/etc/hosts', originalHosts);
    }
    for (const record of servers.values()) {
      record.server.close();
    }
  });

  test('an address outside the blocked ranges still renders', async () => {
    const result = await capture.captureScreenshot(urlFor('192.0.2.1', servers.get('public').port, '/ok'), fast);
    assert.equal(result.success, true);
    assert.equal(result.metadata.title, 'ALLOWED_PAGE');
    assert.match(result.data, /^iVBORw0KGgo/);
  });

  test('captureElement still renders an address outside the blocked ranges', async () => {
    const result = await capture.captureElement(urlFor('192.0.2.1', servers.get('public').port, '/ok'), '#m', fast);
    assert.equal(result.success, true);
    assert.match(result.data, /^iVBORw0KGgo/);
  });

  const directCases = [
    ['loopback', 'loop', '127.0.0.1'],
    ['the rest of the loopback range', 'loop2', '127.0.0.2'],
    ['10.0.0.0/8', 'rfc10', '10.66.66.10'],
    ['172.16.0.0/12', 'rfc172', '172.16.66.10'],
    ['192.168.0.0/16', 'rfc192', '192.168.66.10'],
    ['the cloud metadata address', 'meta', '169.254.169.254'],
    ['other link-local addresses', 'link', '169.254.66.10'],
    ['IPv6 loopback', 'v6', '::1'],
    ['IPv6 unique-local addresses', 'ula', 'fc00::66'],
  ];

  for (const [label, id, host] of directCases) {
    test(`captureScreenshot rejects ${label} before connecting`, async () => {
      const target = urlFor(host, servers.get(id).port, '/direct');
      await assertBlocked(label, [id], () => capture.captureScreenshot(target, fast));
    });
  }

  test('captureScreenshot rejects localhost before connecting', async () => {
    const target = urlFor('localhost', servers.get('loop').port, '/local');
    await assertBlocked('localhost', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot rejects a name that resolves to loopback', async () => {
    const target = urlFor('ssrf-loopback.test', servers.get('loop').port, '/named');
    await assertBlocked('ssrf-loopback.test', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot rejects a name that resolves to the metadata address', async () => {
    const target = urlFor('ssrf-metadata.test', servers.get('meta').port, '/named');
    await assertBlocked('ssrf-metadata.test', ['meta'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot rejects a decimal encoding of loopback', async () => {
    const target = `http://2130706433:${servers.get('loop').port}/decimal`;
    await assertBlocked('decimal loopback', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot rejects an IPv4-mapped loopback address', async () => {
    const target = `http://[::ffff:127.0.0.1]:${servers.get('loop').port}/mapped`;
    await assertBlocked('mapped loopback', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot rejects an IPv4-mapped metadata address', async () => {
    const target = `http://[::ffff:169.254.169.254]:${servers.get('meta').port}/mapped`;
    await assertBlocked('mapped metadata', ['meta'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot rejects the unspecified address before it reaches loopback', async () => {
    const target = `http://0.0.0.0:${servers.get('loop').port}/unspec`;
    await assertBlocked('unspecified', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot rejects https to loopback before connecting', async () => {
    const port = servers.get('https').port;
    const before = httpsConnections;
    await assertBlocked('https loopback', [], () => capture.captureScreenshot(`https://127.0.0.1:${port}/secure`, fast));
    assert.equal(httpsConnections, before, 'https loopback: a blocked address received a connection');
  });

  test('captureScreenshot does not follow a redirect to loopback', async () => {
    const target = urlFor('192.0.2.1', servers.get('public').port, '/to-loop');
    await assertBlocked('redirect to loopback', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot does not follow a redirect to the metadata address', async () => {
    const target = urlFor('192.0.2.1', servers.get('public').port, '/to-meta');
    await assertBlocked('redirect to metadata', ['meta'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot checks every redirect hop', async () => {
    const target = urlFor('192.0.2.1', servers.get('public').port, '/hop');
    await assertBlocked('two-hop redirect', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot resolves the host of a redirect before following it', async () => {
    const target = urlFor('192.0.2.1', servers.get('public').port, '/to-name');
    await assertBlocked('redirect to loopback name', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureScreenshot does not request a loopback document embedded by an allowed page', async () => {
    const target = urlFor('192.0.2.1', servers.get('public').port, '/iframe');
    await assertNoContact('iframe', ['loop'], () => capture.captureScreenshot(target, fast));
  });

  test('captureElement rejects loopback before connecting', async () => {
    const target = urlFor('127.0.0.1', servers.get('loop').port, '/element');
    await assertBlocked('element loopback', ['loop'], () => capture.captureElement(target, '#m', fast));
  });

  test('captureElement rejects the metadata address before connecting', async () => {
    const target = urlFor('169.254.169.254', servers.get('meta').port, '/element');
    await assertBlocked('element metadata', ['meta'], () => capture.captureElement(target, '#m', fast));
  });

  test('captureElement rejects a name that resolves to loopback', async () => {
    const target = urlFor('ssrf-loopback.test', servers.get('loop').port, '/element-name');
    await assertBlocked('element name', ['loop'], () => capture.captureElement(target, '#m', fast));
  });

  test('captureElement does not follow a redirect to loopback', async () => {
    const target = urlFor('192.0.2.1', servers.get('public').port, '/to-loop');
    await assertBlocked('element redirect', ['loop'], () => capture.captureElement(target, '#m', fast));
  });

  test('a later DNS answer cannot move the browser onto loopback', async () => {
    const publicPort = servers.get('public').port;
    await new Promise((resolve, reject) => {
      const server = createServer((_req, res) => sendHtml(res, 'LOOP_REBIND'));
      server.listen(publicPort, '127.0.0.1', () => {
        servers.set('rebind', { server, host: '127.0.0.1', port: publicPort, hits: 0 });
        server.on('request', () => {
          servers.get('rebind').hits += 1;
        });
        resolve();
      });
      server.once('error', reject);
    });

    const helperPath = fileURLToPath(new URL('./dns-helper.mjs', import.meta.url));
    const helper = spawn('sudo', ['-n', process.execPath, helperPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let helperPid = 0;
    let helperLog = '';
    helper.stderr.on('data', (chunk) => {
      helperLog += chunk.toString();
    });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`DNS helper did not start: ${helperLog}`)), 5000);
      helper.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        const match = text.match(/ready (\d+)/);
        if (match) {
          helperPid = Number(match[1]);
          clearTimeout(timer);
          resolve();
        }
      });
      helper.once('exit', (code) => reject(new Error(`DNS helper exited ${code}: ${helperLog}`)));
    });

    const resolvBackup = readFileSync('/etc/resolv.conf');
    await capture.close();
    capture = null;
    try {
      await ready;
      writeAsRoot('/etc/resolv.conf', 'nameserver 127.0.0.1\noptions timeout:1 attempts:1\n');
      const lookedUp = await dns.lookup('rebind.ssrf.test');
      assert.equal(lookedUp.address, '192.0.2.1');
      capture = new ScreenshotCapture({ timeout: 10000 });
      const before = hits('rebind');
      let result;
      try {
        result = await capture.captureScreenshot(`http://rebind.ssrf.test:${publicPort}/rebind`, fast);
      } catch {
        result = null;
      }
      assert.equal(hits('rebind'), before, 'the browser followed a second lookup to loopback');
      if (result) {
        assert.notEqual(result.metadata.title, 'LOOP_REBIND');
      }
    } finally {
      writeAsRoot('/etc/resolv.conf', resolvBackup);
      if (capture) {
        await capture.close();
        capture = null;
      }
      if (helperPid) {
        try {
          execFileSync('sudo', ['-n', 'kill', String(helperPid)], { stdio: 'ignore' });
        } catch {
          helper.kill('SIGTERM');
        }
      } else {
        helper.kill('SIGTERM');
      }
    }
  });

  test('MCP capture_screenshot rejects loopback before connecting', async () => {
    const loopUrl = urlFor('127.0.0.1', servers.get('loop').port, '/mcp');
    const before = hits('loop');
    const result = await mcpCall('capture_screenshot', {
      url: loopUrl,
      standardDelay: false,
      waitUntil: 'domcontentloaded',
    });
    assert.equal(hits('loop'), before, 'MCP capture_screenshot contacted loopback');
    assert.equal(result.isError, true);
  });

  test('MCP capture_screenshot does not follow a redirect to the metadata address', async () => {
    const redirectUrl = urlFor('192.0.2.1', servers.get('public').port, '/to-meta');
    const before = hits('meta');
    const result = await mcpCall('capture_screenshot', {
      url: redirectUrl,
      standardDelay: false,
      waitUntil: 'domcontentloaded',
    });
    assert.equal(hits('meta'), before, 'MCP capture_screenshot followed a redirect to the metadata address');
    assert.equal(result.isError, true);
  });

  test('MCP capture_element rejects loopback before connecting', async () => {
    const loopUrl = urlFor('127.0.0.1', servers.get('loop').port, '/mcp-element');
    const before = hits('loop');
    const result = await mcpCall('capture_element', {
      url: loopUrl,
      selector: '#m',
      standardDelay: false,
    });
    assert.equal(hits('loop'), before, 'MCP capture_element contacted loopback');
    assert.equal(result.isError, true);
  });

  test('MCP capture_screenshot still renders an address outside the blocked ranges', async () => {
    const result = await mcpCall('capture_screenshot', {
      url: urlFor('192.0.2.1', servers.get('public').port, '/ok'),
      standardDelay: false,
      waitUntil: 'domcontentloaded',
    });
    assert.notEqual(result.isError, true);
    const image = result.content.find((item) => item.type === 'image');
    assert.match(image.data, /^iVBORw0KGgo/);
    const text = result.content.map((item) => item.text || '').join('\n');
    assert.match(text, /ALLOWED_PAGE/);
  });
});

let mcpClient;

async function mcpCall(name, args) {
  if (!mcpClient) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(root, 'index.js')],
      env: { ...process.env },
      stderr: 'ignore',
    });
    mcpClient = new Client({ name: 'ssrf-test', version: '1.0.0' }, { capabilities: {} });
    await mcpClient.connect(transport);
  }
  return mcpClient.callTool({ name, arguments: args });
}
