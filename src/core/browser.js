/**
 * Helper Playwright: dipakai untuk target yang butuh JS/rendering,
 * login, atau interaksi (klik, scroll, tunggu selector).
 */
const DEFAULT_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';

/** @param {object} [options] */
export async function withBrowser(runner, options = {}) {
  const { headless = true, device = null, args = [], timeoutMs = 45_000 } = options;
  const { chromium } = await import('playwright');

  const browser = await chromium.launch({
    headless,
    args: ['--no-sandbox', '--disable-dev-shm-usage', ...args],
  });

  try {
    const context = await browser.newContext({
      userAgent: DEFAULT_UA,
      viewport: { width: 1366, height: 900 },
      locale: 'id-ID',
      ...device,
    });
    context.setDefaultTimeout(timeoutMs);
    context.setDefaultNavigationTimeout(timeoutMs);

    const page = await context.newPage();
    return await runner({ browser, context, page });
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * @param {import('playwright').Page} page
 * @param {string} url
 * @param {object} [options]
 */
export async function gotoAndSettle(page, url, options = {}) {
  const { waitUntil = 'domcontentloaded', waitFor = null, delayMs = 0 } = options;
  await page.goto(url, { waitUntil });
  if (waitFor) {
    await page.waitForSelector(waitFor, { state: 'attached' });
  }
  if (delayMs > 0) {
    await page.waitForTimeout(delayMs);
  }
  return page;
}

export { DEFAULT_UA as BROWSER_UA };
