// Test double for the browser process. Delay and network-idle waits live in
// src/screenshot.js and run against this page. Selector and function waits
// are honored here the way Puppeteer WaitTask does when the condition is
// never met: the caller-supplied timeout is passed to setTimeout unchanged.

function pause(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function createPage() {
  return {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    async setViewport() {},
    async setUserAgent() {},
    async goto() {},
    on() {},
    async screenshot() {
      return TINY_PNG_BASE64;
    },
    async title() {
      return 'Example';
    },
    async viewport() {
      return { width: 1920, height: 1080 };
    },
    async close() {},
    async waitForSelector(_selector, options = {}) {
      await pause(options.timeout);
    },
    async waitForFunction(_pageFunction, options = {}) {
      await pause(options.timeout);
    },
  };
}

export default {
  async launch() {
    return {
      async newPage() {
        console.error('PAGE_OPENED');
        return createPage();
      },
      async close() {},
    };
  },
};
