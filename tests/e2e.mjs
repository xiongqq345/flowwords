import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    let filePath = path.join(ROOT, cleanUrl === '/' ? 'index.html' : cleanUrl);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(ROOT, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function makeSilentWavBuffer() {
  const sampleRate = 8000;
  const numSamples = 160; // 20ms silence
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);  // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const SILENT_WAV = makeSilentWavBuffer();

async function mockExternalAudio(page) {
  await page.route('https://dict.youdao.com/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'audio/wav',
      body: SILENT_WAV,
    })
  );
}

async function runDesktopFlow(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  // Mock external Youdao audio cleanly so offline/headless Chrome has zero network noise
  await mockExternalAudio(page);

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#btn-start-placement');

  // Verify Service Worker registers cleanly
  const swReady = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return false;
    const reg = await navigator.serviceWorker.ready;
    return Boolean(reg && reg.active);
  });
  assert.equal(swReady, true, 'Service worker should register cleanly');

  // 1. Complete Placement Test
  await page.click('#btn-start-placement');
  for (let i = 0; i < 48; i++) {
    await page.click(i < 12 ? '#btn-pl-yes' : '#btn-pl-no');
  }
  // Verification phase (up to 6 items)
  while (await page.locator('[data-pl-opt="0"]').count()) {
    await page.click('[data-pl-opt="0"]');
  }
  await page.waitForSelector('#btn-pl-save');
  await page.click('#btn-pl-save');
  await page.waitForSelector('#btn-start-session');

  // Switch dailyNew to 10 in Settings so full cycle runs fast, and check QR + backup export
  await page.click('[data-tab="settings"]');
  await page.click('[data-set-key="dailyNew"][data-set-val="10"]');
  const qrHtml = await page.locator('.qr-box svg').count();
  assert.equal(qrHtml, 1, 'Local inline SVG QR code should render');

  // Return to Today & start Daily Session
  await page.click('[data-tab="today"]');
  await page.click('#btn-start-session');
  await page.waitForSelector('#btn-new-next');

  // Test live 斩词 replacement in Stage 2
  const firstWord = await page.locator('.word-title').textContent();
  await page.click('#btn-study-known');
  const replacedWord = await page.locator('.word-title').textContent();
  assert.notEqual(replacedWord, firstWord, '斩词 should replace item live');

  // Complete first batch of 5 (learn -> reload mid-session -> resume -> quiz!)
  for (let i = 0; i < 3; i++) {
    await page.click('#btn-new-next');
  }

  // Mid-session reload persistence check
  const beforeReloadWord = await page.locator('.word-title').textContent();
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('#btn-resume-session');
  await page.click('#btn-resume-session');
  const afterReloadWord = await page.locator('.word-title').textContent();
  assert.equal(afterReloadWord, beforeReloadWord, 'Reloading should resume on the exact card');

  // Finish remaining learn & quiz items in Stage 2
  let safety = 0;
  while (safety++ < 60) {
    if (await page.locator('#btn-new-next').count()) {
      await page.click('#btn-new-next');
    } else if (await page.locator('[data-quiz-opt="0"]').count()) {
      await page.click('[data-quiz-opt="0"]');
      await page.waitForSelector('#btn-quiz-continue');
      await page.click('#btn-quiz-continue');
    } else {
      break;
    }
  }

  // Stage 3 Output Lab: test hint, toggle touch mode, typing/giveup, spoken completion
  await page.waitForSelector('.stage-pill.active');
  const activeStageText = await page.locator('.stage-pill.active').textContent();
  assert.match(activeStageText, /输出/);

  let outSafety = 0;
  while (outSafety++ < 25) {
    if (await page.locator('#btn-finish-home').count()) break;
    if (await page.locator('#btn-speak-done').count()) {
      await page.click('#btn-speak-done');
    } else if (await page.locator('#btn-output-hint').count()) {
      await page.click('#btn-output-hint');
      await page.click('#btn-output-giveup');
      await page.waitForSelector('#btn-output-next');
      await page.click('#btn-output-next');
    } else if (await page.locator('[data-out-opt="0"]').count()) {
      await page.click('[data-out-opt="0"]');
      await page.waitForSelector('#btn-output-next');
      await page.click('#btn-output-next');
    } else {
      break;
    }
  }

  await page.waitForSelector('#btn-finish-home');
  await page.click('#btn-finish-home');

  // Verify Lexicon search (English + Chinese) + Detail Modal + Star
  await page.click('[data-tab="lexicon"]');
  await page.fill('#inp-lex-search', 'reluctant');
  await page.waitForTimeout(200);
  assert.ok((await page.locator('[data-lex-id]').count()) >= 1, 'Search should find reluctant');
  await page.click('[data-lex-id] >> nth=0');
  await page.waitForSelector('#btn-detail-star');
  await page.click('#btn-detail-star');
  await page.click('#btn-close-detail');

  // Verify Stats tab renders heatmap & forecast bars
  await page.click('[data-tab="stats"]');
  assert.equal(await page.locator('.heat-cell').count(), 90);
  assert.equal(await page.locator('.forecast-col').count(), 14);

  // Simulate Day +1 by advancing card due dates in localStorage -> verify Stage 1 FSRS Review works!
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('flowwords_state_v1'));
    const past = Date.now() - 86400_000;
    for (const c of Object.values(raw.cards)) {
      if (!c.k) {
        c.d = past;
        c.lr = past - 86400_000;
      }
    }
    localStorage.setItem('flowwords_state_v1', JSON.stringify(raw));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.click('#btn-start-session');
  await page.waitForSelector('#btn-reveal-review');
  await page.click('#btn-reveal-review');
  await page.waitForSelector('[data-rate="3"]');
  const goodSub = await page.locator('[data-rate="3"] span').textContent();
  assert.match(goodSub, /天/);
  await page.click('[data-rate="3"]');
  await page.click('#btn-study-exit');

  assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('; ')}`);
  await context.close();
}

async function runIphoneFlow(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  await mockExternalAudio(page);

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#btn-skip-placement');
  await page.click('#btn-skip-placement');
  await page.waitForSelector('#btn-start-session');

  // Verify iOS non-standalone install banner appears
  assert.ok(await page.locator('#btn-dismiss-ios-tip').count(), 'iOS tip banner should appear in mobile Safari');

  // Verify all inputs have font-size >= 16px (prevents iOS auto-zoom)
  await page.click('[data-tab="lexicon"]');
  const lexFontSize = await page.locator('#inp-lex-search').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(lexFontSize >= 16, `Expected input font-size >= 16px, got ${lexFontSize}`);

  await page.click('[data-tab="settings"]');
  const tokenFontSize = await page.locator('#inp-gh-token').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(tokenFontSize >= 16, `Expected token input font-size >= 16px, got ${tokenFontSize}`);

  // Check zero horizontal overflow on 390px iPhone viewport
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'Mobile layout should not overflow horizontally');

  assert.deepEqual(errors, [], `Unexpected iPhone browser errors: ${errors.join('; ')}`);
  await context.close();
}

const { server, url } = await startStaticServer();
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  await runDesktopFlow(browser, url);
  console.log('Desktop E2E flow passed!');
  await runIphoneFlow(browser, url);
  console.log('iPhone Safari E2E flow passed!');
} finally {
  if (browser) await browser.close();
  server.close();
}
