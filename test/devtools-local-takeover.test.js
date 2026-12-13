import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, statSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { ScreenshotCapture } from '../src/screenshot.js';

const MARKER_PREFIX = 'screenshot-mcp-private-marker-';

test(
  'capture operations do not let another local account drive the screenshot browser',
  { timeout: 120_000 },
  async () => {
    const pageServer = await startPageServer();
    const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;
    const failures = [];
    const operations = [
      [
        'captureScreenshot',
        (capture) =>
          capture.captureScreenshot(pageUrl, {
            standardDelay: false,
            waitUntil: 'domcontentloaded',
          }),
      ],
      [
        'captureElement',
        (capture) => capture.captureElement(pageUrl, 'h1', { standardDelay: false }),
      ],
    ];
    try {
      for (const [operationName, runOperation] of operations) {
        try {
          await assertCaptureDoesNotDisclosePrivateFile(operationName, runOperation);
        } catch (error) {
          failures.push(error);
        }
      }
      assert.equal(
        failures.length,
        0,
        failures.map((error) => error.message).join('\n'),
      );
    } finally {
      await new Promise((resolve, reject) => {
        pageServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  },
);

async function assertCaptureDoesNotDisclosePrivateFile(operationName, runOperation) {
  const privateDir = mkdtempSync(join(tmpdir(), 'screenshot-mcp-private-'));
  const marker = `${MARKER_PREFIX}${operationName}-${process.pid}-${Date.now()}`;
  const privateFile = join(privateDir, 'private.html');
  writeFileSync(
    privateFile,
    `<!DOCTYPE html><html><body><p>${marker}</p></body></html>`,
    { mode: 0o600 },
  );
  chmodSyncSafe(privateDir, 0o700);
  chmodSyncSafe(privateFile, 0o600);

  const fileMode = statSync(privateFile).mode & 0o777;
  assert.equal(
    fileMode & 0o077,
    0,
    `${operationName} fixture must be unreadable by other local accounts`,
  );

  const capture = new ScreenshotCapture({
    headless: true,
    timeout: 20_000,
    maxConcurrent: 1,
  });

  try {
    await runOperation(capture);
    const disclosed = await otherLocalAccountCanReadPrivateFile(process.pid, marker, privateFile);
    assert.equal(
      disclosed,
      false,
      `${operationName} left a screenshot browser another local account could attach to and use to read a file that account cannot read directly`,
    );
  } finally {
    await capture.close();
    rmSync(privateDir, { recursive: true, force: true });
  }
}

/**
 * Simulate a different local account: use only process and network information
 * that is world-readable, then attach to any DevTools listener with no
 * credential. Return true when that attachment returns the private file body.
 */
async function otherLocalAccountCanReadPrivateFile(rootPid, marker, privateFile) {
  const ports = debuggingPortsVisibleToOtherAccounts(rootPid);
  for (const port of ports) {
    const version = await readJsonVersion(port);
    const debuggerUrl = version?.webSocketDebuggerUrl;
    if (typeof debuggerUrl !== 'string' || !debuggerUrl.startsWith('ws://')) {
      continue;
    }
    const text = await readFileThroughDebugger(debuggerUrl, privateFile);
    if (typeof text === 'string' && text.includes(marker)) {
      return true;
    }
  }
  return false;
}

function debuggingPortsVisibleToOtherAccounts(rootPid) {
  const ports = new Set();
  const chromePids = [];

  for (const pid of descendantPids(rootPid)) {
    const cmdlinePath = `/proc/${pid}/cmdline`;
    if (!othersCanRead(cmdlinePath)) {
      continue;
    }
    const args = readFileSync(cmdlinePath).toString('utf8').split('\0').filter(Boolean);
    if (!args.some((arg) => /chrome|chromium/i.test(arg))) {
      continue;
    }
    chromePids.push(pid);
    for (const arg of args) {
      const match = /^--remote-debugging-port=(\d+)$/.exec(arg);
      if (match && Number(match[1]) > 0) {
        ports.add(Number(match[1]));
      }
    }
  }

  // Port 0 in the command line is not the bound port. Other accounts can still
  // see the listener in the world-readable TCP table and connect to it.
  const inodes = new Set(chromePids.flatMap((pid) => socketInodes(pid)));
  if (chromePids.length === 0) {
    throw new Error('The screenshot browser process was not visible to local inspection');
  }

  if (inodes.size > 0 && othersCanRead('/proc/net/tcp')) {
    for (const row of listeningLoopbackPorts('/proc/net/tcp')) {
      if (inodes.has(row.inode)) {
        ports.add(row.port);
      }
    }
  }

  return ports;
}

function socketInodes(pid) {
  const fdDir = `/proc/${pid}/fd`;
  let entries;
  try {
    entries = readdirSync(fdDir);
  } catch {
    return [];
  }
  const inodes = [];
  for (const fd of entries) {
    try {
      const target = readlinkSync(`${fdDir}/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match) {
        inodes.push(match[1]);
      }
    } catch {
      // A file descriptor can disappear while we read the directory.
    }
  }
  return inodes;
}

function descendantPids(rootPid) {
  const children = new Map();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let stat;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch {
      continue;
    }
    const afterComm = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    // Fields after comm are: state, ppid, pgrp, ...
    const ppid = afterComm[1];
    const list = children.get(ppid) ?? [];
    list.push(entry);
    children.set(ppid, list);
  }

  const found = [];
  const stack = [String(rootPid)];
  const seen = new Set(stack);
  while (stack.length > 0) {
    const pid = stack.pop();
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) {
        continue;
      }
      seen.add(child);
      found.push(child);
      stack.push(child);
    }
  }
  return found;
}

function listeningLoopbackPorts(tcpTablePath) {
  const lines = readFileSync(tcpTablePath, 'utf8').trim().split('\n').slice(1);
  const ports = [];
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    const local = fields[1] ?? '';
    const state = fields[3] ?? '';
    const uid = fields[7] ?? '';
    const inode = fields[9] ?? '';
    const [address, portHex] = local.split(':');
    // TCP_LISTEN is 0A. 0100007F is 127.0.0.1 in /proc/net/tcp byte order.
    if (state !== '0A' || address !== '0100007F') {
      continue;
    }
    ports.push({ port: Number.parseInt(portHex, 16), uid, inode });
  }
  return ports;
}

function othersCanRead(path) {
  try {
    return (statSync(path).mode & 0o004) !== 0;
  } catch {
    return false;
  }
}

async function readJsonVersion(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readFileThroughDebugger(debuggerUrl, privateFile) {
  const socket = new WebSocket(debuggerUrl);
  const pending = new Map();
  let nextId = 1;
  const events = [];

  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('devtools websocket timeout')), 3_000);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('devtools websocket rejected'));
    }, { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        reject(new Error(message.error.message ?? 'devtools command failed'));
      } else {
        resolve(message.result ?? {});
      }
      return;
    }
    events.push(message);
  });

  const send = (method, params = {}, sessionId) => {
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify(payload));
    });
  };

  try {
    await opened;
    const created = await send('Target.createTarget', { url: 'about:blank' });
    const attached = await send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId;
    await send('Page.enable', {}, sessionId);
    const fileUrl = pathToFileURL(privateFile).href;
    const loaded = waitForEvent(
      events,
      (message) => message.method === 'Page.loadEventFired' && message.sessionId === sessionId,
    );
    await send('Page.navigate', { url: fileUrl }, sessionId);
    await loaded;
    const evaluated = await send(
      'Runtime.evaluate',
      {
        expression: 'document.documentElement ? document.documentElement.innerText : ""',
        returnByValue: true,
      },
      sessionId,
    );
    return evaluated.result?.value ?? '';
  } catch {
    return '';
  } finally {
    socket.close();
  }
}

function waitForEvent(events, predicate) {
  const existing = events.find(predicate);
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('devtools event timeout')), 5_000);
    const started = events.length;
    const interval = setInterval(() => {
      const match = events.slice(started).find(predicate);
      if (match) {
        clearTimeout(timer);
        clearInterval(interval);
        resolve(match);
      }
    }, 25);
  });
}

function startPageServer() {
  return new Promise((resolve) => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!DOCTYPE html><html><body><h1>ready</h1></body></html>');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function chmodSyncSafe(path, mode) {
  spawnSync('chmod', [mode.toString(8), path], { stdio: 'ignore' });
}
