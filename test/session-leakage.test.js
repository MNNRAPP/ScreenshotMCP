import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { ScreenshotCapture } from '../src/screenshot.js';

// These tests describe the isolation the capture tools must provide.
// They fail while one browser profile is reused across calls.

const AUTHENTICATED = '#ff0000';
const ANONYMOUS = '#00ff00';
const STORED = '#0000ff';
const EMPTY_STORAGE = '#ffff00';
const CREDENTIALED = '#ff00ff';
const NO_CREDENTIALS = '#00ffff';

const PLACEHOLDER_USER = 'placeholder-user';
const PLACEHOLDER_PASS = 'placeholder-pass';

function html(color, { storage = false } = {}) {
  const script = storage
    ? `<script>
        const params = new URLSearchParams(location.search);
        if (params.get('plant') === '1') localStorage.setItem('session', 'present');
        if (localStorage.getItem('session') === 'present') {
          const stored = '${STORED}';
          document.documentElement.style.background = stored;
          document.body.style.background = stored;
          document.getElementById('state').style.background = stored;
        }
      </script>`
    : '';
  return `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:${color}}
    #state{width:160px;height:160px;background:${color}}
  </style></head><body><div id="state"></div>${script}</body></html>`;
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return cookies;
}

function startSite() {
  const pendingTokens = new Set();
  const sessions = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');

    if (url.pathname === '/cookie/login') {
      const token = url.searchParams.get('token');
      if (token && pendingTokens.has(token)) {
        pendingTokens.delete(token);
        const sid = randomBytes(8).toString('hex');
        sessions.add(sid);
        res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly`);
        res.end(html(AUTHENTICATED));
        return;
      }
      res.end(html(ANONYMOUS));
      return;
    }

    if (url.pathname === '/cookie/home') {
      const sid = parseCookies(req.headers.cookie).sid;
      res.end(html(sid && sessions.has(sid) ? AUTHENTICATED : ANONYMOUS));
      return;
    }

    if (url.pathname === '/storage') {
      res.end(html(EMPTY_STORAGE, { storage: true }));
      return;
    }

    if (url.pathname === '/basic/login' || url.pathname === '/basic/home') {
      const expected = `Basic ${Buffer.from(`${PLACEHOLDER_USER}:${PLACEHOLDER_PASS}`).toString('base64')}`;
      const ok = req.headers.authorization === expected;
      // The login URL challenges so Chromium will apply credentials embedded in that URL.
      // The later URL must not challenge: a fresh context has nothing cached and must render
      // the unsigned page instead of waiting on an authentication dialog.
      if (url.pathname === '/basic/login' && !ok) {
        res.statusCode = 401;
        res.setHeader('WWW-Authenticate', 'Basic realm="screenshot-test"');
        res.end(html(NO_CREDENTIALS));
        return;
      }
      res.end(html(ok ? CREDENTIALED : NO_CREDENTIALS));
      return;
    }

    res.statusCode = 404;
    res.end(html(ANONYMOUS));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        base: `http://127.0.0.1:${port}`,
        issueToken() {
          const token = randomBytes(16).toString('hex');
          pendingTokens.add(token);
          return token;
        },
        close() {
          return new Promise((done, reject) => {
            server.close((err) => (err ? reject(err) : done()));
          });
        },
      });
    });
  });
}

async function sampleColor(base64) {
  const { data, info } = await sharp(Buffer.from(base64, 'base64'))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const x = Math.min(4, info.width - 1);
  const y = Math.min(4, info.height - 1);
  const index = (y * info.width + x) * info.channels;
  const [r, g, b] = [data[index], data[index + 1], data[index + 2]];
  const named = {
    [AUTHENTICATED]: 'authenticated',
    [ANONYMOUS]: 'anonymous',
    [STORED]: 'stored',
    [EMPTY_STORAGE]: 'empty-storage',
    [CREDENTIALED]: 'credentialed',
    [NO_CREDENTIALS]: 'no-credentials',
  };
  const hex = `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
  return named[hex] || `unrecognized(${hex})`;
}

const screenshotOptions = {
  standardDelay: false,
  waitUntil: 'load',
  viewport: { width: 200, height: 200 },
};

async function runCapture(capture, kind, url) {
  if (kind === 'screenshot') {
    return capture.captureScreenshot(url, screenshotOptions);
  }
  return capture.captureElement(url, '#state', {
    standardDelay: false,
    viewport: screenshotOptions.viewport,
  });
}

describe('shared browser profile session leakage', { concurrency: 1 }, () => {
  let site;

  before(async () => {
    site = await startSite();
  });

  after(async () => {
    await site.close();
  });

  const mechanisms = [
    {
      name: 'cookie session from a one-time login URL',
      planted: 'authenticated',
      isolated: 'anonymous',
      plantUrl(token) {
        return `${site.base}/cookie/login?token=${token}`;
      },
      readUrl() {
        return `${site.base}/cookie/home`;
      },
    },
    {
      name: 'localStorage value from an earlier capture',
      planted: 'stored',
      isolated: 'empty-storage',
      plantUrl() {
        return `${site.base}/storage?plant=1`;
      },
      readUrl() {
        return `${site.base}/storage`;
      },
    },
    {
      name: 'cached HTTP credential from an earlier capture',
      planted: 'credentialed',
      isolated: 'no-credentials',
      plantUrl() {
        return `http://${PLACEHOLDER_USER}:${PLACEHOLDER_PASS}@127.0.0.1:${site.port}/basic/login`;
      },
      readUrl() {
        return `${site.base}/basic/home`;
      },
    },
  ];

  const flows = [
    ['screenshot', 'screenshot'],
    ['element', 'element'],
    ['screenshot', 'element'],
    ['element', 'screenshot'],
  ];

  for (const mechanism of mechanisms) {
    for (const [plantKind, readKind] of flows) {
      it(`capture_${readKind} does not show a ${mechanism.name} planted by capture_${plantKind}`, async () => {
        const capture = new ScreenshotCapture({ timeout: 20000 });
        try {
          const token = site.issueToken();
          const planted = await runCapture(capture, plantKind, mechanism.plantUrl(token));
          assert.equal(
            await sampleColor(planted.data),
            mechanism.planted,
            'the planting capture should show the signed-in page',
          );

          const later = await runCapture(capture, readKind, mechanism.readUrl());
          assert.equal(
            await sampleColor(later.data),
            mechanism.isolated,
            'a later capture of the same origin must not reuse the earlier session',
          );
        } finally {
          await capture.close();
        }
      });
    }
  }
});
