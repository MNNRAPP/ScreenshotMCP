import { register } from 'node:module';

register('./fake-puppeteer-loader.js', {
  parentURL: import.meta.url,
});
