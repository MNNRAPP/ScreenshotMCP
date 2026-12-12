import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Spec for full-page capture waits. These tests fail while caller-supplied
// delays and wait intervals are honored without a server-side maximum.
//
// Contract once the vulnerability is fixed:
// - The maximum wait is the server browser timeout (BROWSER_TIMEOUT, otherwise
//   30000). A caller-supplied duration strictly above that maximum is refused.
// - A duration equal to the maximum is still accepted.
// - Refusal happens before a browser page is opened, and it does not leave a
//   full-page concurrency slot occupied.
// - The tool result is an error whose text contains "maximum" and the maximum
//   in milliseconds.
// - The same maximum applies to every caller-supplied wait on full-page
//   capture: additional delay, waitFor type "timeout", waitFor timeout,
//   network-idle idle interval (waitFor.value or waitFor.idleTime), selector
//   timeout, and function timeout.
//
// capture_element is not covered. It has no caller-supplied wait duration.

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REGISTER_FAKE_BROWSER = fileURLToPath(
  new URL('./fixtures/register-fake-puppeteer.js', import.meta.url),
);
const DEFAULT_MAXIMUM_MS = 30000;
const LONGEST_TIMER_MS = 2147483647;
const PAGE_URL = 'https://example.com';

function startServer(browserTimeout) {
  const env = { ...process.env };
  delete env.BROWSER_TIMEOUT;
  delete env.MAX_CONCURRENT_SCREENSHOTS;
  if (browserTimeout !== undefined) {
    env.BROWSER_TIMEOUT = String(browserTimeout);
  }

  const child = spawn(process.execPath, ['--import', REGISTER_FAKE_BROWSER, 'index.js'], {
    cwd: REPO_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  let stdout = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    let newline = stdout.indexOf('\n');
    while (newline !== -1) {
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      newline = stdout.indexOf('\n');
      if (!line.trim()) {
        continue;
      }
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });

  function pagesOpened() {
    return (stderr.match(/PAGE_OPENED/g) || []).length;
  }

  function callTool(id, args, timeoutMs) {
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(
          `no tool response for id ${id} within ${timeoutMs}ms; pages opened: ${pagesOpened()}`,
        ));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'capture_screenshot',
        arguments: args,
      },
    })}\n`);
    return response;
  }

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not start; stderr: ${stderr}`));
    }, 5000);
    const check = () => {
      if (stderr.includes('Screenshot MCP Server running on stdio')) {
        clearTimeout(timer);
        resolve();
        return;
      }
      setTimeout(check, 15);
    };
    check();
  });

  return { child, exited, callTool, pagesOpened, ready, stderr: () => stderr };
}

async function withServer(browserTimeout, run) {
  const server = startServer(browserTimeout);
  try {
    await server.ready;
    await run(server);
  } finally {
    server.child.kill('SIGKILL');
    await server.exited;
  }
}

function resultText(response) {
  return (response.result?.content || []).map((item) => item.text || '').join('\n');
}

function assertWaitRefused(response, maximumMs) {
  assert.equal(response.result?.isError, true, JSON.stringify(response));
  const text = resultText(response);
  assert.match(text, /maximum/i, text);
  assert.match(text, new RegExp(String(maximumMs)), text);
  assert.doesNotMatch(text, /Too many concurrent/, text);
}

async function pagesSettled(server) {
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  return server.pagesOpened();
}

describe('full-page capture wait limits', { concurrency: 1 }, () => {
  test('refuses the longest schedulable delay before opening a page', async () => {
    await withServer(undefined, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        delay: LONGEST_TIMER_MS,
        standardDelay: false,
        waitUntil: 'load',
      }, 800);
      assertWaitRefused(response, DEFAULT_MAXIMUM_MS);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('refuses a delay just above the configured browser timeout', async () => {
    await withServer(200, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        delay: 400,
        standardDelay: false,
        waitUntil: 'load',
      }, 150);
      assertWaitRefused(response, 200);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('still captures when the additional delay equals the browser timeout', async () => {
    await withServer(200, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        delay: 200,
        standardDelay: false,
        waitUntil: 'load',
      }, 2000);
      assert.notEqual(response.result?.isError, true, resultText(response));
      assert.ok(response.result.content.some((item) => item.type === 'image'));
      assert.ok(await pagesSettled(server) >= 1);
    });
  });

  test('refuses a waitFor timeout duration above the browser timeout', async () => {
    await withServer(undefined, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        standardDelay: false,
        waitUntil: 'load',
        waitFor: {
          type: 'timeout',
          value: String(LONGEST_TIMER_MS),
        },
      }, 800);
      assertWaitRefused(response, DEFAULT_MAXIMUM_MS);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('refuses a network-idle timeout and idle interval above the browser timeout', async () => {
    await withServer(undefined, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        standardDelay: false,
        waitUntil: 'load',
        waitFor: {
          type: 'networkidle',
          value: String(LONGEST_TIMER_MS),
          timeout: LONGEST_TIMER_MS,
          idleTime: LONGEST_TIMER_MS,
        },
      }, 800);
      assertWaitRefused(response, DEFAULT_MAXIMUM_MS);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('refuses a network-idle timeout when the idle interval itself is short', async () => {
    await withServer(200, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        standardDelay: false,
        waitUntil: 'load',
        waitFor: {
          type: 'networkidle',
          value: '50',
          timeout: 1000,
          idleTime: 50,
        },
      }, 200);
      assertWaitRefused(response, 200);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('refuses a network-idle interval supplied only as idleTime', async () => {
    await withServer(undefined, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        standardDelay: false,
        waitUntil: 'load',
        waitFor: {
          type: 'networkidle',
          timeout: LONGEST_TIMER_MS,
          idleTime: LONGEST_TIMER_MS,
        },
      }, 800);
      assertWaitRefused(response, DEFAULT_MAXIMUM_MS);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('refuses a selector wait above the browser timeout', async () => {
    await withServer(undefined, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        standardDelay: false,
        waitUntil: 'load',
        waitFor: {
          type: 'selector',
          value: 'h1',
          timeout: LONGEST_TIMER_MS,
        },
      }, 800);
      assertWaitRefused(response, DEFAULT_MAXIMUM_MS);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('refuses a function wait above the browser timeout', async () => {
    await withServer(undefined, async (server) => {
      const response = await server.callTool(1, {
        url: PAGE_URL,
        standardDelay: false,
        waitUntil: 'load',
        waitFor: {
          type: 'function',
          value: 'false',
          timeout: LONGEST_TIMER_MS,
        },
      }, 800);
      assertWaitRefused(response, DEFAULT_MAXIMUM_MS);
      assert.equal(await pagesSettled(server), 0);
    });
  });

  test('five oversized delays do not consume the full-page slots', async () => {
    await withServer(undefined, async (server) => {
      const calls = [];
      for (let id = 1; id <= 5; id += 1) {
        calls.push(server.callTool(id, {
          url: PAGE_URL,
          delay: LONGEST_TIMER_MS,
          standardDelay: false,
          waitUntil: 'load',
        }, 800));
      }
      const responses = await Promise.all(calls);
      for (const response of responses) {
        assertWaitRefused(response, DEFAULT_MAXIMUM_MS);
      }
      assert.equal(await pagesSettled(server), 0);

      const followUp = await server.callTool(6, {
        url: PAGE_URL,
        standardDelay: false,
        waitUntil: 'load',
      }, 2000);
      assert.notEqual(followUp.result?.isError, true, resultText(followUp));
      assert.ok(followUp.result.content.some((item) => item.type === 'image'));
    });
  });
});
