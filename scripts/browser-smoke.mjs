import { chromium } from 'playwright';

try {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<h1>Local browser smoke test</h1>');
    if (await page.locator('h1').count() !== 1) {
      throw new Error('Expected one heading in the browser smoke test page');
    }
  } finally {
    await browser.close();
  }
  console.log('HEADLESS_CHROMIUM_OK');
} catch (error) {
  console.log('HEADLESS_CHROMIUM_FAILED');
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
