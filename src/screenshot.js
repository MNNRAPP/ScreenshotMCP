import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { DEVICE_PRESETS, MAX_IMAGE_DIMENSION, validateUrl, validateViewport, sanitizeSelector, createError } from './utils.js';

// Largest clip edge, in CSS pixels, whose rendered image stays within
// MAX_IMAGE_DIMENSION. Puppeteer can round a fractional clip up by one pixel.
function maxClipEdge(page) {
  const deviceScaleFactor = page.viewport()?.deviceScaleFactor || 1;
  return Math.floor(MAX_IMAGE_DIMENSION / deviceScaleFactor) - 1;
}

export class ScreenshotCapture {
  constructor(options = {}) {
    this.options = {
      headless: options.headless !== false,
      timeout: options.timeout || 30000,
      maxConcurrent: options.maxConcurrent || 5,
      ...options
    };
    this.browser = null;
    this.activeScreenshots = 0;
  }

  async initialize() {
    if (!this.browser) {
      this.browser = await puppeteer.launch({
        headless: this.options.headless,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-accelerated-2d-canvas',
          '--no-first-run',
          '--no-zygote',
          '--single-process',
          '--disable-gpu'
        ]
      });
    }
    return this.browser;
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }

  async captureScreenshot(url, options = {}) {
    if (this.activeScreenshots >= this.options.maxConcurrent) {
      throw createError('Too many concurrent screenshot requests', 'RATE_LIMIT_EXCEEDED');
    }

    this.activeScreenshots++;

    try {
      const validatedUrl = validateUrl(url);
      await this.initialize();

      const page = await this.browser.newPage();
      
      try {
        // Configure viewport
        await this.configureViewport(page, options.viewport);
        
        // Set timeouts
        page.setDefaultTimeout(this.options.timeout);
        page.setDefaultNavigationTimeout(this.options.timeout);

        // Navigate to URL
        await page.goto(validatedUrl, {
          waitUntil: options.waitUntil || 'networkidle2',
          timeout: this.options.timeout
        });

        // Wait for specific conditions if provided
        if (options.waitFor) {
          await this.waitForCondition(page, options.waitFor);
        }

        // Standard delay after networkidle2 for better stability
        const standardDelay = options.standardDelay !== false ? 2500 : 0;
        if (standardDelay > 0) {
          await new Promise(resolve => setTimeout(resolve, standardDelay));
        }

        // Additional delay if specified
        if (options.delay) {
          await new Promise(resolve => setTimeout(resolve, options.delay));
        }

        // The clip is fixed before capture so the browser never renders an
        // image above the budget, even if the page grows during capture.
        const maxEdge = maxClipEdge(page);
        const documentSize = await page.evaluate(() => ({
          width: document.documentElement.scrollWidth,
          height: document.documentElement.scrollHeight
        }));
        const screenshotOptions = {
          type: 'png',
          encoding: 'base64',
          ...options.screenshotOptions,
          fullPage: false,
          captureBeyondViewport: true,
          clip: {
            x: 0,
            y: 0,
            width: Math.max(1, Math.min(documentSize.width, maxEdge)),
            height: Math.max(1, Math.min(documentSize.height, maxEdge))
          }
        };

        const screenshotBase64 = await page.screenshot(screenshotOptions);

        const screenshotBuffer = Buffer.from(screenshotBase64, 'base64');
        let metadata;
        try {
          metadata = await sharp(screenshotBuffer).metadata();
        } catch (err) {
          throw createError('Failed to read screenshot metadata', 'IMAGE_METADATA_ERROR', { originalError: err.message });
        }

        // * Encode back to base64
        const finalBase64 = screenshotBuffer.toString('base64');

        return {
          success: true,
          data: finalBase64,
          metadata: {
            url: validatedUrl,
            timestamp: new Date().toISOString(),
            viewport: await page.viewport(),
            title: await page.title(),
            imageWidth: metadata.width,
            imageHeight: metadata.height
          }
        };

      } finally {
        await page.close();
      }

    } catch (error) {
      throw createError(
        `Screenshot capture failed: ${error.message}`,
        'CAPTURE_FAILED',
        { url, originalError: error.message }
      );
    } finally {
      this.activeScreenshots--;
    }
  }

  async configureViewport(page, viewportConfig = {}) {
    let viewport;

    if (viewportConfig.preset && DEVICE_PRESETS[viewportConfig.preset]) {
      viewport = { ...DEVICE_PRESETS[viewportConfig.preset] };
    } else {
      viewport = {
        width: viewportConfig.width || 1920,
        height: viewportConfig.height || 1080,
        deviceScaleFactor: viewportConfig.deviceScaleFactor || 1,
        isMobile: viewportConfig.isMobile || false,
        hasTouch: viewportConfig.hasTouch || false,
        userAgent: viewportConfig.userAgent
      };
    }

    validateViewport(viewport);

    await page.setViewport(viewport);
    
    if (viewport.userAgent) {
      await page.setUserAgent(viewport.userAgent);
    }
  }

  async waitForCondition(page, waitFor) {
    const { type, value, timeout = 10000, idleTime = 2000 } = waitFor;

    switch (type) {
      case 'selector':
        const selector = sanitizeSelector(value);
        if (!selector) {
          throw createError('Invalid selector provided', 'INVALID_SELECTOR');
        }
        await page.waitForSelector(selector, { timeout });
        break;

      case 'function':
        await page.waitForFunction(value, { timeout });
        break;

      case 'timeout':
        await new Promise(resolve => setTimeout(resolve, parseInt(value)));
        break;

      case 'networkidle':
        // Smarter network idle with longer idle times
        const idleTimeMs = parseInt(value) || idleTime;
        // Wait for network to be idle for the specified duration
        let lastRequestTime = Date.now();
        const checkInterval = 100;
        
        // Monitor network activity
        page.on('request', () => {
          lastRequestTime = Date.now();
        });
        
        page.on('response', () => {
          lastRequestTime = Date.now();
        });
        
        // Wait until network has been idle for the specified time
        const startTime = Date.now();
        while (Date.now() - startTime < timeout) {
          if (Date.now() - lastRequestTime >= idleTimeMs) {
            break;
          }
          await new Promise(resolve => setTimeout(resolve, checkInterval));
        }
        break;

      default:
        throw createError(`Unknown wait condition type: ${type}`, 'INVALID_WAIT_CONDITION');
    }
  }

  async captureElement(url, selector, options = {}) {
    const validatedUrl = validateUrl(url);
    const validatedSelector = sanitizeSelector(selector);
    
    if (!validatedSelector) {
      throw createError('Invalid selector provided', 'INVALID_SELECTOR');
    }

    await this.initialize();
    const page = await this.browser.newPage();

    try {
      await this.configureViewport(page, options.viewport);
      await page.goto(validatedUrl, { waitUntil: 'networkidle2' });

      // Standard delay after networkidle2 for better stability
      const standardDelay = options.standardDelay !== false ? 2500 : 0;
      if (standardDelay > 0) {
        await new Promise(resolve => setTimeout(resolve, standardDelay));
      }

      const element = await page.$(validatedSelector);
      if (!element) {
        throw createError(`Element not found: ${validatedSelector}`, 'ELEMENT_NOT_FOUND');
      }

      const box = await element.boundingBox();
      if (!box || box.width === 0 || box.height === 0) {
        throw createError(`Element is not visible: ${validatedSelector}`, 'ELEMENT_NOT_VISIBLE');
      }

      // A clip with fixed width and height keeps the rendered image within the
      // budget even if the element grows during capture.
      const maxEdge = maxClipEdge(page);
      const screenshotBase64 = await element.screenshot({
        type: 'png',
        encoding: 'base64',
        captureBeyondViewport: true,
        clip: {
          x: 0,
          y: 0,
          width: Math.min(box.width, maxEdge),
          height: Math.min(box.height, maxEdge)
        }
      });

      const screenshotBuffer = Buffer.from(screenshotBase64, 'base64');
      let metadata;
      try {
        metadata = await sharp(screenshotBuffer).metadata();
      } catch (err) {
        throw createError('Failed to read element screenshot metadata', 'IMAGE_METADATA_ERROR', { originalError: err.message });
      }

      // * Encode back to base64
      const finalBase64 = screenshotBuffer.toString('base64');

      return {
        success: true,
        data: finalBase64,
        metadata: {
          url: validatedUrl,
          selector: validatedSelector,
          timestamp: new Date().toISOString(),
          imageWidth: metadata.width,
          imageHeight: metadata.height
        }
      };

    } finally {
      await page.close();
    }
  }
}