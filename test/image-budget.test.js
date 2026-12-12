import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';
import puppeteer from 'puppeteer';
import { DEVICE_PRESETS, validateViewport } from '../src/utils.js';

// Image budget the server already documents: neither edge of a screenshot may
// exceed 8000 pixels, and deviceScaleFactor may not exceed the published
// maximum of 3. The cap has to hold for the viewport that is applied and for
// the PNG the browser returns. Resizing or rejecting after that PNG exists
// still fails, including when the page grows after an earlier measurement.
const MAX_IMAGE_DIMENSION = 8000;
const MAX_DEVICE_SCALE = 3;

const observedPngs = [];
const observedViewports = [];

function readPngSize(buffer) {
  if (!buffer || buffer.length < 24) {
    return null;
  }
  if (buffer[0] !== 0x89 || buffer.toString('ascii', 1, 4) !== 'PNG') {
    return null;
  }
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') {
    return null;
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function notePngBytes(buffer) {
  const size = readPngSize(buffer);
  if (size) {
    observedPngs.push(size);
  }
}

function noteScreenshotResult(data) {
  if (Buffer.isBuffer(data)) {
    notePngBytes(data);
    return;
  }
  if (typeof data === 'string') {
    notePngBytes(Buffer.from(data.slice(0, 64), 'base64'));
  }
}

async function growMarkedPage(page) {
  await page.evaluate(() => {
    const marked = document.getElementById('grow-on-capture');
    if (!marked) {
      return 0;
    }
    // Change size only once capture has started, then read layout so the
    // screenshot cannot keep using the size from an earlier measurement.
    marked.style.width = '400px';
    marked.style.height = '12000px';
    return document.documentElement.scrollHeight;
  });
}

const originalLaunch = puppeteer.launch;
puppeteer.launch = async function launchWithBudgetProbe(options) {
  const browser = await originalLaunch.call(puppeteer, options);
  const originalNewPage = browser.newPage.bind(browser);
  browser.newPage = async function newPageWithBudgetProbe(...args) {
    const page = await originalNewPage(...args);
    const originalSetViewport = page.setViewport.bind(page);
    page.setViewport = async function recordViewport(viewport) {
      observedViewports.push({ ...viewport });
      return originalSetViewport(viewport);
    };
    const originalScreenshot = page.screenshot.bind(page);
    page.screenshot = async function screenshotAfterGrowth(options) {
      await growMarkedPage(page);
      const captured = await originalScreenshot(options);
      noteScreenshotResult(captured);
      return captured;
    };
    const originalQuery = page.$.bind(page);
    page.$ = async function queryWithLateGrowth(selector) {
      const handle = await originalQuery(selector);
      if (!handle) {
        return handle;
      }
      const originalElementScreenshot = handle.screenshot.bind(handle);
      handle.screenshot = async function elementScreenshotAfterGrowth(options) {
        await growMarkedPage(page);
        return originalElementScreenshot(options);
      };
      return handle;
    };
    return page;
  };
  return browser;
};

const { ScreenshotCapture } = await import('../src/screenshot.js');

const pages = new Map();

function htmlDocument({ width, height, grow = false }) {
  const id = grow ? 'grow-on-capture' : 'box';
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <style>
      html, body { margin: 0; padding: 0; background: #fff; }
      #${id} { width: ${width}px; height: ${height}px; background: #c33; }
    </style>
  </head>
  <body><div id="${id}"></div></body>
</html>`;
}

function registerPage(pathname, document) {
  pages.set(pathname, document);
  return pathname;
}

let server;
let baseUrl;
let capture;

function budgetViolations(result) {
  const violations = [];
  for (const png of observedPngs) {
    if (png.width > MAX_IMAGE_DIMENSION || png.height > MAX_IMAGE_DIMENSION) {
      violations.push(`browser PNG ${png.width}x${png.height}`);
    }
  }
  for (const viewport of observedViewports) {
    const scale = viewport.deviceScaleFactor ?? 1;
    if (!(scale >= 0.1 && scale <= MAX_DEVICE_SCALE)) {
      violations.push(`deviceScaleFactor ${scale} applied to the viewport`);
    }
    const scaledWidth = viewport.width * scale;
    const scaledHeight = viewport.height * scale;
    if (scaledWidth > MAX_IMAGE_DIMENSION || scaledHeight > MAX_IMAGE_DIMENSION) {
      violations.push(
        `viewport ${viewport.width}x${viewport.height} at scale ${scale} exceeds the image budget`
      );
    }
  }
  if (result?.metadata) {
    const { imageWidth, imageHeight, viewport } = result.metadata;
    if (imageWidth > MAX_IMAGE_DIMENSION || imageHeight > MAX_IMAGE_DIMENSION) {
      violations.push(`reported image ${imageWidth}x${imageHeight}`);
    }
    if (viewport?.deviceScaleFactor > MAX_DEVICE_SCALE) {
      violations.push(`reported deviceScaleFactor ${viewport.deviceScaleFactor}`);
    }
    const returned = readPngSize(Buffer.from(result.data, 'base64'));
    if (returned && (returned.width > MAX_IMAGE_DIMENSION || returned.height > MAX_IMAGE_DIMENSION)) {
      violations.push(`returned PNG ${returned.width}x${returned.height}`);
    }
  }
  return violations;
}

async function attempt(fn) {
  observedPngs.length = 0;
  observedViewports.length = 0;
  try {
    const result = await fn();
    return { result, violations: budgetViolations(result) };
  } catch (error) {
    return { error, violations: budgetViolations(undefined) };
  }
}

function assertWithinBudget(outcome) {
  assert.deepEqual(
    outcome.violations,
    [],
    `image budget exceeded before the capture was refused: ${outcome.violations.join('; ')}`
  );
}

describe('screenshot image budget', { concurrency: 1 }, () => {
  before(async () => {
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
      const body = pages.get(pathname);
      if (!body) {
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('not found');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(body);
    });
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    capture = new ScreenshotCapture({ headless: true, timeout: 20000 });
  });

  after(async () => {
    await capture?.close();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    puppeteer.launch = originalLaunch;
  });

  test('validateViewport caps device scale and the scaled viewport', () => {
    assert.doesNotThrow(() => validateViewport({ ...DEVICE_PRESETS.mobile }));
    assert.doesNotThrow(() => validateViewport({ ...DEVICE_PRESETS.tablet }));
    assert.doesNotThrow(() => validateViewport({ ...DEVICE_PRESETS.desktop }));
    assert.doesNotThrow(() =>
      validateViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 })
    );
    assert.doesNotThrow(() =>
      validateViewport({ width: 2000, height: 2000, deviceScaleFactor: MAX_DEVICE_SCALE })
    );

    for (const deviceScaleFactor of [MAX_DEVICE_SCALE + 0.1, 8, 20, 0, 0.05, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => validateViewport({ width: 800, height: 600, deviceScaleFactor }),
        { message: /device scale/i },
        `deviceScaleFactor ${deviceScaleFactor} must be rejected`
      );
    }

    assert.throws(
      () => validateViewport({ width: 5000, height: 1080, deviceScaleFactor: 3 }),
      { message: /8000/ },
      'width times device scale must stay inside the image budget'
    );
    assert.throws(
      () => validateViewport({ width: 800, height: 5000, deviceScaleFactor: 2 }),
      { message: /8000/ },
      'height times device scale must stay inside the image budget'
    );
    assert.throws(() => validateViewport({ width: 5001, height: 600, deviceScaleFactor: 1 }));
    assert.throws(() => validateViewport({ width: 800, height: 99, deviceScaleFactor: 1 }));
  });

  test('a page inside the budget still captures', async () => {
    const path = registerPage(
      '/within-budget',
      htmlDocument({ width: 640, height: 700 })
    );
    const outcome = await attempt(() =>
      capture.captureScreenshot(`${baseUrl}${path}`, {
        standardDelay: false,
        waitUntil: 'load',
        viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
      })
    );
    assertWithinBudget(outcome);
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.result.success, true);
    assert.ok(outcome.result.metadata.imageHeight >= 700);
    assert.ok(outcome.result.metadata.imageHeight <= MAX_IMAGE_DIMENSION);
  });

  test('full-page capture refuses or clips a document taller than 8000 pixels before decode', async () => {
    const path = registerPage(
      '/tall-page',
      htmlDocument({ width: 400, height: 9000 })
    );
    const outcome = await attempt(() =>
      capture.captureScreenshot(`${baseUrl}${path}`, {
        standardDelay: false,
        waitUntil: 'load',
        viewport: { width: 400, height: 300, deviceScaleFactor: 1 },
      })
    );
    assertWithinBudget(outcome);
  });

  test('full-page capture refuses or clips a document wider than 8000 pixels before decode', async () => {
    const path = registerPage(
      '/wide-page',
      htmlDocument({ width: 9000, height: 200 })
    );
    const outcome = await attempt(() =>
      capture.captureScreenshot(`${baseUrl}${path}`, {
        standardDelay: false,
        waitUntil: 'load',
        viewport: { width: 400, height: 300, deviceScaleFactor: 1 },
      })
    );
    assertWithinBudget(outcome);
  });

  test('element capture refuses or clips an element taller than 8000 pixels before decode', async () => {
    const path = registerPage(
      '/tall-element',
      htmlDocument({ width: 200, height: 9000 })
    );
    const outcome = await attempt(() =>
      capture.captureElement(`${baseUrl}${path}`, '#box', {
        standardDelay: false,
        viewport: { width: 400, height: 300, deviceScaleFactor: 1 },
      })
    );
    assertWithinBudget(outcome);
  });

  test('a legal device scale still cannot push the captured page past 8000 device pixels', async () => {
    const path = registerPage(
      '/scaled-page',
      htmlDocument({ width: 400, height: 4000 })
    );
    const outcome = await attempt(() =>
      capture.captureScreenshot(`${baseUrl}${path}`, {
        standardDelay: false,
        waitUntil: 'load',
        viewport: { width: 800, height: 600, deviceScaleFactor: 3 },
      })
    );
    assertWithinBudget(outcome);
  });

  test('an unbounded device scale is not applied to the viewport or the element capture', async () => {
    const path = registerPage(
      '/scaled-element',
      htmlDocument({ width: 200, height: 1500 })
    );
    const outcome = await attempt(() =>
      capture.captureElement(`${baseUrl}${path}`, '#box', {
        standardDelay: false,
        viewport: { width: 400, height: 300, deviceScaleFactor: 8 },
      })
    );
    assertWithinBudget(outcome);
  });

  test('full-page capture stays inside the budget when the page grows after it is measured', async () => {
    const path = registerPage(
      '/grow-page',
      htmlDocument({ width: 200, height: 400, grow: true })
    );
    const outcome = await attempt(() =>
      capture.captureScreenshot(`${baseUrl}${path}`, {
        standardDelay: false,
        waitUntil: 'load',
        viewport: { width: 400, height: 300, deviceScaleFactor: 1 },
      })
    );
    assertWithinBudget(outcome);
  });

  test('element capture stays inside the budget when the element grows after it is measured', async () => {
    const path = registerPage(
      '/grow-element',
      htmlDocument({ width: 200, height: 400, grow: true })
    );
    const outcome = await attempt(() =>
      capture.captureElement(`${baseUrl}${path}`, '#grow-on-capture', {
        standardDelay: false,
        viewport: { width: 400, height: 300, deviceScaleFactor: 1 },
      })
    );
    assertWithinBudget(outcome);
  });

  test('a device preset does not bypass the image budget for a tall page', async () => {
    const path = registerPage(
      '/preset-tall',
      htmlDocument({ width: 300, height: 5000 })
    );
    const outcome = await attempt(() =>
      capture.captureScreenshot(`${baseUrl}${path}`, {
        standardDelay: false,
        waitUntil: 'load',
        viewport: { preset: 'mobile' },
      })
    );
    assertWithinBudget(outcome);
  });
});
