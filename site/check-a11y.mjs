import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'astro';

function parseRgb(cssColor) {
  const nums = cssColor.match(/[\d.]+/g)?.map(Number) ?? [];
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
}

function relativeLuminance([r, g, b]) {
  const lin = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(parseRgb(c1));
  const l2 = relativeLuminance(parseRgb(c2));
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

const server = await preview({ server: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, colorScheme: 'light' });
  const base = 'http://127.0.0.1:' + server.port + '/research-os/';
  let totalTablesChecked = 0;

  for (const path of [
    '',
    'handbook/contradict-map/',
    'handbook/getting-started/',
    'handbook/',
    'handbook/known-limitations/',
    'handbook/laws/',
    'handbook/operator-playbook/',
    'handbook/pack-publish/',
    'handbook/recovery/',
    'handbook/reference/',
    'handbook/reviewer-calibration/',
    'handbook/section-scoped-waivers/',
    'handbook/source-card-audit/',
    'handbook/workflow/',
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
        const luminance = (name) => {
          probe.style.color = 'var(--sl-color-' + name + ')';
          const [r, g, b] = getComputedStyle(probe).color.match(/\d+/g).map((v) => {
            const c = v / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        return (luminance('bg') + 0.05) / (luminance('text-accent') + 0.05);
      });
      assert.ok(ratio >= 4.5, path + ' contrast ' + ratio);

      // bb1a9516: Every Markdown table must be wrapped in a keyboard-focusable
      // .st-table-wrap scroll container with unique aria-label and scope="col" headers.
      const tableAudit = await page.evaluate(() => {
        const tables = Array.from(document.querySelectorAll('.sl-markdown-content table'));
        const labels = new Set();
        const issues = [];
        for (const table of tables) {
          const wrap = table.parentElement;
          if (!wrap || !wrap.classList.contains('st-table-wrap')) {
            issues.push('table missing .st-table-wrap parent');
            continue;
          }
          if (wrap.getAttribute('tabindex') !== '0') issues.push('wrapper missing tabindex=0');
          if (wrap.getAttribute('role') !== 'group') issues.push('wrapper missing role=group');
          const label = wrap.getAttribute('aria-label') || '';
          if (!label.trim()) issues.push('wrapper missing aria-label');
          if (labels.has(label)) issues.push('duplicate table aria-label: ' + label);
          labels.add(label);
          if (getComputedStyle(wrap).overflowX !== 'auto') {
            issues.push('wrapper overflow-x is ' + getComputedStyle(wrap).overflowX);
          }
          if (getComputedStyle(table).overflowX !== 'visible') {
            issues.push('inner table overflow-x is ' + getComputedStyle(table).overflowX);
          }
          const ths = Array.from(table.querySelectorAll('thead th'));
          for (const th of ths) {
            if (th.getAttribute('scope') !== 'col') {
              issues.push('thead th missing scope=col: ' + th.textContent?.trim());
            }
          }
        }
        return { count: tables.length, issues };
      });
      assert.deepEqual(tableAudit.issues, [], path + ' table a11y issues');
      totalTablesChecked += tableAudit.count;
      console.log(path, 'accent=' + ratio.toFixed(2), 'tables=' + tableAudit.count);
      continue;
    }
    for (const selector of ['[data-copy-card] pre']) {
      const regions = page.locator(selector);
      assert.ok(await regions.count());
      for (const region of await regions.all()) {
        assert.equal(await region.getAttribute('tabindex'), '0');
        assert.ok(await region.getAttribute('aria-label'));
        assert.equal(await region.evaluate((el) => getComputedStyle(el).overflowX), 'auto');
      }
    }
    await page.keyboard.press('Tab');
    const footer = page.locator('footer a').first();
    await footer.focus({ timeout: 3000 });
    assert.equal(await footer.evaluate((el) => getComputedStyle(el).outlineColor), 'rgb(167, 243, 208)');
    assert.equal(
      await page.locator('button[data-site-theme-copy]').first().evaluate((el) => getComputedStyle(el).borderColor),
      'rgb(113, 113, 122)',
    );
  }
  assert.ok(totalTablesChecked >= 10, 'Expected >=10 handbook tables checked, saw ' + totalTablesChecked);

  // 3a9657c9: Desktop Starlight search button WCAG 2.2 SC 2.5.3 Label in Name
  // + SC 1.4.11 >= 3.0:1 border contrast in both light and dark themes.
  for (const scheme of ['light', 'dark']) {
    const desktop = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      colorScheme: scheme,
    });
    try {
      assert.equal((await desktop.goto(base + 'handbook/reference/')).status(), 200);
      await desktop.waitForSelector('button[data-open-modal]:not([disabled])', { timeout: 5000 });

      const searchCheck = await desktop.evaluate(() => {
        const btn = document.querySelector('button[data-open-modal]');
        const ariaLabel = btn.getAttribute('aria-label');
        const visibleText = (btn.innerText || '').replace(/\s+/g, ' ').trim();
        const textContent = (btn.textContent || '').replace(/\s+/g, ' ').trim();
        const btnStyle = getComputedStyle(btn);
        const headerBg = getComputedStyle(document.querySelector('header') || document.body).backgroundColor;
        const btnBg = btnStyle.backgroundColor;
        return {
          ariaLabel,
          visibleText,
          textContent,
          borderColor: btnStyle.borderTopColor,
          btnBg,
          headerBg,
        };
      });

      assert.equal(searchCheck.ariaLabel, null, scheme + ': button[data-open-modal] must not override label via aria-label');
      assert.ok(
        searchCheck.visibleText.toLowerCase().includes('search'),
        scheme + ': visible text should contain Search, got ' + JSON.stringify(searchCheck.visibleText),
      );
      assert.ok(
        searchCheck.textContent.toLowerCase().includes(searchCheck.visibleText.toLowerCase()),
        `${scheme}: accessible text (${JSON.stringify(searchCheck.textContent)}) must contain visible text (${JSON.stringify(searchCheck.visibleText)})`,
      );
      const triggerContrastVsBtn = contrastRatio(searchCheck.borderColor, searchCheck.btnBg);
      const triggerContrastVsHeader = contrastRatio(searchCheck.borderColor, searchCheck.headerBg);
      assert.ok(
        triggerContrastVsBtn >= 3.0 && triggerContrastVsHeader >= 3.0,
        `${scheme}: search trigger border contrast too low (vs btn=${triggerContrastVsBtn.toFixed(2)}, vs header=${triggerContrastVsHeader.toFixed(2)})`,
      );

      // Open search dialog and verify Pagefind input border contrast >= 3.0:1
      await desktop.click('button[data-open-modal]');
      await desktop.waitForSelector('.pagefind-ui__search-input', { timeout: 5000 });
      const modalCheck = await desktop.evaluate(() => {
        const input = document.querySelector('.pagefind-ui__search-input');
        const dialog = document.querySelector('site-search dialog');
        return {
          inputBorder: getComputedStyle(input).borderTopColor,
          inputBg: getComputedStyle(input).backgroundColor,
          dialogBg: getComputedStyle(dialog).backgroundColor,
        };
      });
      const inputContrastVsBg = contrastRatio(modalCheck.inputBorder, modalCheck.inputBg);
      const inputContrastVsDialog = contrastRatio(modalCheck.inputBorder, modalCheck.dialogBg);
      assert.ok(
        inputContrastVsBg >= 3.0 && inputContrastVsDialog >= 3.0,
        `${scheme}: search input border contrast too low (vs inputBg=${inputContrastVsBg.toFixed(2)}, vs dialogBg=${inputContrastVsDialog.toFixed(2)})`,
      );
      console.log(
        `desktop[${scheme}] search-trigger-contrast=${Math.min(triggerContrastVsBtn, triggerContrastVsHeader).toFixed(2)} input-contrast=${Math.min(inputContrastVsBg, inputContrastVsDialog).toFixed(2)}`,
      );

      // 3e260f13: Expressive Code scrollable pre focus ring contrast >= 3.0:1 (WCAG 2.2 SC 1.4.11 & 2.4.7)
      await desktop.keyboard.press('Escape');
      const codeFocus = await desktop.evaluate(() => {
        const blocks = Array.from(document.querySelectorAll('.expressive-code pre'));
        if (blocks.length === 0) return null;
        const pre = blocks[0];
        const container = pre.closest('.expressive-code') || pre;
        const probe = document.createElement('span');
        probe.style.color = 'var(--ec-focusBrd)';
        container.append(probe);
        const focusColor = getComputedStyle(probe).color;
        probe.remove();
        return {
          count: blocks.length,
          focusColor,
          preBg: getComputedStyle(pre).backgroundColor,
        };
      });
      if (codeFocus) {
        const ecContrast = contrastRatio(codeFocus.focusColor, codeFocus.preBg);
        assert.ok(
          ecContrast >= 3.0,
          `${scheme}: Expressive Code focus ring contrast ${ecContrast.toFixed(2)}:1 < 3.0:1 (ring=${codeFocus.focusColor}, bg=${codeFocus.preBg})`,
        );
        console.log(`desktop[${scheme}] expressive-code-focus-contrast=${ecContrast.toFixed(2)} blocks=${codeFocus.count}`);
      }
    } finally {
      await desktop.close();
    }
  }
} finally {
  await browser?.close();
  await server.stop();
}
