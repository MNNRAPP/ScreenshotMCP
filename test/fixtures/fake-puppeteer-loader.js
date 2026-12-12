export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'puppeteer') {
    return {
      url: new URL('./fake-puppeteer.js', import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
