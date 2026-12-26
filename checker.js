// Instagram checker: one Chromium, one page at a time, sized for a 512 MB container.
const fs   = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
// Instagram's "this profile does not exist" page. Only this counts as banned.
const UNAVAILABLE = "(Sorry, this page isn[’']t available|Profile isn[’']t available|Page Not Found)";
// Restart Chromium now and then so its memory cannot creep up for days.
const RECYCLE_AFTER = 100;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseNum(str) {
  if (!str) return null;
  str = str.trim().replace(/,/g, '');
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[str.slice(-1).toLowerCase()];
  return mult ? String(Math.round(parseFloat(str) * mult)) : str;
}

function getChromePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
  if (typeof process.pkg === 'undefined') return undefined;

  // Running inside pkg exe: find bundled or system Chrome.
  const cache = path.join(path.dirname(process.execPath), '.cache', 'puppeteer', 'chrome');
  const bundled = fs.existsSync(cache)
    ? fs.readdirSync(cache).sort().reverse().map(v => path.join(cache, v, 'chrome-win64', 'chrome.exe'))
    : [];
  return [
    ...bundled,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].find(p => fs.existsSync(p));
}

// ─── Browser ──────────────────────────────────────────────────────────────────
let browser = null;
let pagesUsed = 0;

async function getBrowser() {
  if (browser && browser.connected && pagesUsed < RECYCLE_AFTER) return browser;
  if (browser) await browser.close().catch(() => {});

  console.log('[browser] Launching Chromium...');
  browser = await require('puppeteer').launch({
    headless: true,
    executablePath: getChromePath(),
    protocolTimeout: 60000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-web-security',
      '--disable-features=IsolateOrigins,site-per-process',
      '--renderer-process-limit=1',
      '--disable-extensions',
      '--disable-background-networking',
      '--mute-audio',
      '--lang=en-US',
      '--js-flags=--max-old-space-size=128',
      '--window-size=1280,800'
    ]
  });
  pagesUsed = 0;
  return browser;
}

// ─── Queue: one check at a time, commands jump ahead of background checks ─────
const queue = [];
const pending = new Map(); // username -> promise, so a slow queue never piles up
let working = false;

async function drain() {
  if (working) return;
  working = true;
  while (queue.length) await queue.shift().run();
  working = false;
}

function check(username, { background = false } = {}) {
  const existing = pending.get(username);
  if (existing) {
    const i = queue.findIndex(j => j.username === username);
    if (!background && i > -1) queue.unshift({ ...queue.splice(i, 1)[0], background });
    return existing;
  }

  const promise = new Promise(resolve => {
    const job = {
      username,
      background,
      run: async () => {
        resolve(await lookup(username));
        pending.delete(username);
      }
    };
    const firstBackground = queue.findIndex(j => j.background);
    if (background || firstBackground === -1) queue.push(job);
    else queue.splice(firstBackground, 0, job);
  });
  pending.set(username, promise);
  drain();
  return promise;
}

// ─── One lookup ───────────────────────────────────────────────────────────────
// Returns account info, or null when we could not tell (callers skip that tick).
async function lookup(username) {
  let result = await load(username);
  if (result === 'error') {
    await sleep(3000);
    result = await load(username);
  }
  // A false "banned" alert is worse than a late one: confirm it a second time.
  if (result && result.banned) {
    await sleep(3000);
    const again = await load(username);
    if (!again || !again.banned) result = again;
  }
  return result === 'error' ? null : result;
}

async function load(username) {
  let context = null;
  try {
    const b = await getBrowser();
    pagesUsed++;
    // Fresh context per check: no cookies or cache carried over.
    context = await b.createBrowserContext();
    const page = await context.newPage();
    await page.setUserAgent(UA);
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    await page.setViewport({ width: 1280, height: 800 });
    await page.setRequestInterception(true);
    page.on('request', req => {
      const skip = ['image', 'media', 'font', 'stylesheet'].includes(req.resourceType());
      (skip ? req.abort() : req.continue()).catch(() => {});
    });

    const response = await page.goto(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 30000
    });

    await page.waitForFunction(pattern =>
      location.pathname.startsWith('/accounts/') ||
      /Followers?/i.test(document.querySelector('meta[property="og:description"]')?.content || '') ||
      new RegExp(pattern, 'i').test(document.body?.innerText || ''),
    { timeout: 10000 }, UNAVAILABLE).catch(() => {});

    const data = await page.evaluate(pattern => ({
      path: location.pathname,
      desc: document.querySelector('meta[property="og:description"]')?.content || '',
      img:  document.querySelector('meta[property="og:image"]')?.content || '',
      unavailable: new RegExp(pattern, 'i').test(`${document.title}\n${document.body?.innerText || ''}`)
    }), UNAVAILABLE);

    const status = response ? response.status() : 0;
    const num = label => parseNum(data.desc.match(new RegExp(`([\\d,.]+[KMB]?)\\s*${label}`, 'i'))?.[1]);
    const followers = num('Followers?');
    const following = num('Following');
    const info = { followers, following, posts: num('Posts?'), profilePic: null, bio: '', isVerified: false };

    if (followers !== null || following !== null) {
      if (data.img) info.profilePic = await fetchPic(page, data.img);
      console.log(`[check] ${username} active: followers=${followers}`);
      return { ...info, banned: false };
    }
    if (!data.path.startsWith('/accounts/') && (status === 404 || data.unavailable)) {
      console.log(`[check] ${username} unavailable`);
      return { ...info, banned: true };
    }
    console.warn(`[check] ${username} unknown: Instagram gave no profile data (HTTP ${status}, ${data.path.startsWith('/accounts/') ? 'login page' : 'no data'})`);
    return null;
  } catch (err) {
    console.error(`[check] ${username} failed:`, err.message);
    return 'error';
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

async function fetchPic(page, url) {
  try {
    const b64 = await page.evaluate(src => new Promise(resolve => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', src, true);
      xhr.responseType = 'arraybuffer';
      xhr.onload = () => {
        if (xhr.status !== 200) return resolve(null);
        let binary = '';
        for (const byte of new Uint8Array(xhr.response)) binary += String.fromCharCode(byte);
        resolve(btoa(binary));
      };
      xhr.onerror = xhr.ontimeout = () => resolve(null);
      xhr.timeout = 8000;
      xhr.send();
    }), url);
    return b64 ? Buffer.from(b64, 'base64') : null;
  } catch (_) {
    return null;
  }
}

async function closeSharedBrowser() {
  queue.length = 0;
  if (browser) await browser.close().catch(() => {});
  browser = null;
}

// setInterval that never starts a tick while the previous one is still running.
function every(fn, ms) {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await fn(); }
    catch (err) { console.error('[watch] tick failed:', err.message); }
    finally { busy = false; }
  }, ms);
}

module.exports = { check, every, closeSharedBrowser };
