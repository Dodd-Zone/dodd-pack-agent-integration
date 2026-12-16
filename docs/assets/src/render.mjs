// Renders each *.html diagram in this folder to ../<name>-dark.png and ../<name>-light.png
// at 2x, headless. Needs: npm i playwright sharp (and a Playwright Chromium).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';

const here = path.dirname(fileURLToPath(import.meta.url));
const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}) });
const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 1400, height: 900 } });
for (const file of fs.readdirSync(here).filter((f) => f.endsWith('.html'))) {
  const name = file.replace(/\.html$/, '');
  for (const theme of ['dark', 'light']) {
    await page.goto(pathToFileURL(path.join(here, file)).href + '?theme=' + theme);
    await page.evaluate(() => document.fonts.ready);
    const png = await page.locator('#frame').screenshot();
    const out = path.join(here, '..', name + '-' + theme + '.png');
    await sharp(png).png({ palette: true, quality: 92, effort: 10, compressionLevel: 9 }).toFile(out);
    console.log(out, fs.statSync(out).size);
  }
}
await browser.close();
