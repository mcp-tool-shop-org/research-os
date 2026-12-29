import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'astro';

const server = await preview({ server: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, colorScheme: 'light' });
  const base = 'http://127.0.0.1:' + server.port + '/research-os/';
  for (const path of [
    "",
    "handbook/contradict-map/",
    "handbook/getting-started/",
    "handbook/",
    "handbook/known-limitations/",
    "handbook/laws/",
    "handbook/operator-playbook/",
    "handbook/pack-publish/",
    "handbook/recovery/",
    "handbook/reference/",
    "handbook/reviewer-calibration/",
    "handbook/section-scoped-waivers/",
    "handbook/source-card-audit/",
    "handbook/workflow/"
]) {
    assert.equal((await page.goto(base + path)).status(), 200);
    assert.equal(await page.locator('h1').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, path);
    if (path) {
      assert.equal(await page.locator('a.site-title img').first().getAttribute('alt', { timeout: 2000 }), '');
      const ratio = await page.evaluate(() => {
        const root = document.documentElement;
        const probe = document.createElement('a');
        root.append(probe);
        const luminance = name => {
          probe.style.color = 'var(--sl-color-' + name + ')';
          const [r, g, b] = getComputedStyle(probe).color.match(/\d+/g).map(v => {
            const c = v / 255;
            return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
          });
          return .2126*r + .7152*g + .0722*b;
        };
        return (luminance('bg') + .05) / (luminance('text-accent') + .05);
      });
      assert.ok(ratio >= 4.5, path + ' contrast ' + ratio);
      console.log(path, ratio.toFixed(2));
      continue;
    }
    for (const selector of ['[data-copy-card] pre']) {
      const regions = page.locator(selector);
      assert.ok(await regions.count());
      for (const region of await regions.all()) {
        assert.equal(await region.getAttribute('tabindex'), '0');
        assert.ok(await region.getAttribute('aria-label'));
        assert.equal(await region.evaluate(el => getComputedStyle(el).overflowX), 'auto');
      }
    }
    await page.keyboard.press('Tab');
    const footer = page.locator('footer a').first();
    await footer.focus({ timeout: 3000 });
    assert.equal(await footer.evaluate(el => getComputedStyle(el).outlineColor), 'rgb(167, 243, 208)');
    assert.equal(await page.locator('button[data-site-theme-copy]').first().evaluate(el => getComputedStyle(el).borderColor), 'rgb(113, 113, 122)');
  }
} finally {
  await browser?.close();
  await server.stop();
}
