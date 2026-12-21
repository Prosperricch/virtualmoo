import 'dotenv/config';
import dns from 'node:dns';
import http from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';
import { MongoClient } from 'mongodb';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import puppeteer from 'puppeteer-core';
import { useMongoAuthState } from './mongoAuthState.js';

// Only needed on your home network (fixes the mongodb+srv lookup). Render sets RENDER=true.
if (!process.env.RENDER) dns.setServers(['8.8.8.8', '1.1.1.1']);

// =====================================================================
//  H2SUB BROWSER AUTOMATION (headless Chrome, logged in once, reused)
// =====================================================================
// ===== H2SUB:START =====
const H2_BASE = process.env.H2SUB_BASE_URL || 'https://h2sub.com/v/';
const LOGIN_URL = H2_BASE + 'login';
const DATA_URL = H2_BASE + 'new_data';
const H2_EMAIL = process.env.H2SUB_EMAIL || process.env.email || process.env.EMAIL;
const H2_PASSWORD = process.env.H2SUB_PASSWORD || process.env.password || process.env.PASSWORD;

const CHROME_PATH =
  process.env.CHROME_PATH ||
  (process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : '/usr/bin/chromium');
const HEADLESS = process.env.HEADLESS !== '0';
const EXTRA_CHROME_ARGS = (process.env.CHROME_ARGS || '').split(/\s+/).filter(Boolean);
const KEEPALIVE_MS = 6 * 60 * 1000;
const BUY_WAIT_MS = Number(process.env.BUY_WAIT_MS || 120000);
const PLANS_STALE_MS = 3 * 60 * 60 * 1000;
const PLANS_REFRESH_MS = 3 * 60 * 60 * 1000;
const PAGE_READY_MS = 9 * 60 * 1000;
const OPTION_WAIT_MS = Number(process.env.OPTION_WAIT_MS || 20000);
const NETWORK_KEYS = ['mtn', 'glo', 'etisalat', 'airtel'];
const BLOCK_RESOURCES = process.env.BLOCK_RESOURCES !== '0';
const BLOCKED_HOSTS = [
  'googletagmanager.com', 'google-analytics.com', 'clarity.ms',
  'wisernotify.com', 'doubleclick.net',
  'cdn.ckeditor.com', 'cdn.datatables.net', 'printjs',
  ...(process.env.BLOCK_HOSTS_EXTRA || '').split(',').map((h) => h.trim()).filter(Boolean),
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toLocaleTimeString('en-GB')}] [h2sub] ${msg}`);

let browser = null;
let page = null;
let queue = Promise.resolve();
let pendingJobs = 0;
let keepaliveTimer = null;
let refreshTimer = null;
let pageReadyAt = 0;
let warming = false;
let plansPersist = null;
const plansCache = new Map();
const refreshing = new Map();

function enqueue(fn) {
  pendingJobs++;
  const run = queue.then(() => fn());
  queue = run.catch(() => {}).then(() => { pendingJobs--; });
  return run;
}

function alive() {
  if (!browser || !page || page.isClosed()) return false;
  return typeof browser.connected === 'boolean' ? browser.connected : browser.isConnected();
}

async function waitFor(predicate, timeoutMs, intervalMs = 300) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return false;
}

async function closeBrowser() {
  if (browser) {
    try { await browser.close(); } catch { /* already gone */ }
  }
  browser = null;
  page = null;
}

async function launchBrowser() {
  await closeBrowser();
  log(`Starting Chrome (${HEADLESS ? 'headless' : 'visible window'}): ${CHROME_PATH}`);

  const args = [
    '--window-size=1366,900',
    '--disable-notifications',
    '--disable-extensions',
    '--disable-gpu',
    '--mute-audio',
    '--no-first-run',
    ...(process.platform === 'win32' ? [] : ['--no-sandbox', '--disable-dev-shm-usage']),
    ...EXTRA_CHROME_ARGS,
  ];
  browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: HEADLESS,
    args,
    defaultViewport: { width: 1366, height: 900 },
  });
  browser.on('disconnected', () => log('Chrome disconnected'));

  page = (await browser.pages())[0] || (await browser.newPage());
  page.setDefaultTimeout(30000);
  page.setDefaultNavigationTimeout(90000);

  const ua = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
  await page.setUserAgent(ua);
  log(`User agent: ${ua}`);

  if (BLOCK_RESOURCES) {
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const blocked =
        ['image', 'media', 'font'].includes(req.resourceType()) ||
        BLOCKED_HOSTS.some((h) => req.url().includes(h));
      (blocked ? req.abort() : req.continue()).catch(() => {});
    });
  } else {
    log('Resource blocking is OFF');
  }

  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) log(`-> page: ${frame.url()}`);
  });
  page.on('response', (res) => {
    const s = res.status();
    if (s >= 300 && s < 400) log(`-> redirect ${s}: ${res.url()}  =>  ${res.headers().location || '?'}`);
  });
  page.on('pageerror', (e) => log(`page script error: ${e.message}`));

  log('Chrome started');
}

async function closePopups(waitMs = 0) {
  const end = Date.now() + waitMs;
  for (;;) {
    const text = await page.evaluate(() => {
      const visible = (e) => e.offsetWidth > 0 && e.offsetHeight > 0;
      const modal = [...document.querySelectorAll('.bootbox.modal')].find(visible);
      if (!modal) return null;
      const t = modal.innerText.replace(/\s+/g, ' ').replace(/^[×✕✖]\s*/, '').trim();
      const btn = modal.querySelector('.bootbox-close-button');
      if (btn) btn.click();
      return t;
    });
    if (text !== null) {
      await page
        .waitForFunction(
          () => ![...document.querySelectorAll('.bootbox.modal')].some((e) => e.offsetWidth > 0 && e.offsetHeight > 0),
          { timeout: 3000 }
        )
        .catch(() => {});
      return text;
    }
    if (Date.now() >= end) return null;
    await sleep(200);
  }
}

async function login() {
  log('Opening the login page...');
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });

  log('Looking for the email field...');
  const emailHandle = await page.waitForFunction(() => {
    const sel = "input:not([type='password']):not([type='hidden']):not([type='checkbox']):not([type='submit'])";
    return [...document.querySelectorAll(sel)].find((e) => e.offsetParent !== null) || null;
  });
  const emailEl = emailHandle.asElement();
  await page.evaluate((el) => { el.value = ''; }, emailEl);
  await emailEl.type(H2_EMAIL, { delay: 15 });

  log('Entering the password...');
  await page.waitForSelector('#password', { visible: true });
  await page.$eval('#password', (el) => { el.value = ''; });
  await page.type('#password', H2_PASSWORD, { delay: 15 });

  log('Clicking Sign In...');
  await page.$eval('#loginsubmit', (b) => b.click());

  const left = await waitFor(() => !page.url().includes('/login'), 30000);
  if (!left) {
    await page.screenshot({ path: 'login_failed.png' }).catch(() => {});
    throw new Error('Login failed (see login_failed.png): wrong credentials, or a CAPTCHA?');
  }
  log(`Logged in (landed on ${page.url()})`);
}

async function ensureSession() {
  log('Checking the session...');
  await page.goto(DATA_URL, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('/login')) {
    log('Not logged in, signing in...');
    await login();
    await page.goto(DATA_URL, { waitUntil: 'domcontentloaded' });
  }
  await page.waitForSelector('#network_operator');
  log('Session OK');
}

async function pickOption(selectId, choice) {
  let handle;
  try {
    handle = await page.waitForFunction(
      (id, wanted) => {
        const opts = [...document.querySelectorAll(`#${id} option`)].filter((o) => o.value);
        if (typeof wanted === 'number') return opts[wanted - 1] || false;
        const w = String(wanted).toLowerCase();
        return (
          opts.find((o) => o.value.toLowerCase() === w) ||
          opts.find((o) => (o.textContent + ' ' + o.value).toLowerCase().includes(w)) ||
          false
        );
      },
      { timeout: OPTION_WAIT_MS },
      selectId,
      choice
    );
  } catch {
    throw new Error(`No option matching "${choice}" appeared in #${selectId}`);
  }
  const label = await page.evaluate((id, opt) => {
    const s = document.getElementById(id);
    s.value = opt.value;
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (window.jQuery) window.jQuery(s).trigger('change');
    return opt.textContent.replace(/\s+/g, ' ').trim();
  }, selectId, handle);
  await handle.dispose();
  log(`  ${selectId} -> ${label}`);
}

async function readPlans(network, group) {
  log(`Reading the ${group.toUpperCase()} plans for ${network}...`);
  pageReadyAt = 0;
  await page.goto(DATA_URL, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('/login')) throw new Error('Session expired (redirected to the login page)');
  await page.waitForSelector('#network_operator');
  await closePopups(4000);

  await pickOption('network_operator', network);

  try {
    await page.waitForFunction(
      () => document.querySelectorAll('#service_group option[value]:not([value=""])').length > 0,
      { timeout: Math.min(OPTION_WAIT_MS, 12000) }
    );
  } catch {
    log(`  ${network} lists no service groups at all, so there are no ${group.toUpperCase()} plans`);
    return [];
  }
  await sleep(800);
  const hasGroup = await page.evaluate(
    (g) => [...document.querySelectorAll('#service_group option')].some((o) => o.value && (o.textContent + ' ' + o.value).toLowerCase().includes(g)),
    group
  );
  if (!hasGroup) {
    log(`  no ${group.toUpperCase()} group for ${network}`);
    return [];
  }
  await pickOption('service_group', group);
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('#data_plan option[value]:not([value=""])').length > 0,
      { timeout: Math.min(OPTION_WAIT_MS, 15000) }
    );
  } catch {
    log(`  ${group.toUpperCase()} exists for ${network} but lists no plans`);
    return [];
  }
  await sleep(1200);

  const plans = await page.evaluate(() =>
    [...document.querySelectorAll('#data_plan option')]
      .filter((o) => o.value)
      .map((o) => ({
        value: o.value,
        label: o.textContent.replace(/\s+/g, ' ').trim(),
        price: Number(o.dataset.price) || null,
      }))
  );
  if (plans.every((p) => p.price)) plans.sort((a, b) => a.price - b.price);
  log(`  found ${plans.length} plans`);
  return plans;
}

const planTtl = (entry) => (entry.plans.length ? PLANS_STALE_MS : 30 * 60 * 1000);
const peekPlans = (network) => plansCache.get(network) || null;
const isWarming = () => warming;
const setPlansPersistence = (fn) => { plansPersist = fn; };

function snapshotPlans() {
  const out = {};
  for (const [net, v] of plansCache) out[net] = v;
  return out;
}

function loadPlansCache(snapshot) {
  for (const [net, v] of Object.entries(snapshot || {})) {
    if (v && Array.isArray(v.plans) && v.at) plansCache.set(net, { at: v.at, plans: v.plans });
  }
}

function refreshNetwork(network) {
  if (refreshing.has(network)) return refreshing.get(network);
  const job = enqueue(async () => {
    if (!alive()) {
      await launchBrowser();
      await ensureSession();
    }
    for (const attempt of [1, 2]) {
      try {
        const plans = await readPlans(network, 'sme');
        plansCache.set(network, { at: Date.now(), plans });
        if (plansPersist) {
          try { await plansPersist(snapshotPlans()); } catch (e) { log(`Could not save the plan cache: ${e.message}`); }
        }
        return plans;
      } catch (e) {
        log(`Reading plans failed (attempt ${attempt}): ${e.message}`);
        if (attempt === 2) throw e;
        if (alive()) await ensureSession();
        else { await launchBrowser(); await ensureSession(); }
      }
    }
    return [];
  }).finally(() => refreshing.delete(network));
  refreshing.set(network, job);
  return job;
}

async function getPlans(network) {
  const hit = plansCache.get(network);
  if (hit) {
    if (Date.now() - hit.at > planTtl(hit)) {
      log(`Plans for ${network} are old, refreshing in the background`);
      refreshNetwork(network).catch(() => {});
    }
    return { status: 'ready', plans: hit.plans };
  }
  if (warming) return { status: 'warming' };
  return { status: 'ready', plans: await refreshNetwork(network) };
}

async function refreshAllPlans({ force = false } = {}) {
  let refreshed = 0;
  for (const net of NETWORK_KEYS) {
    const hit = plansCache.get(net);
    if (!force && hit && Date.now() - hit.at <= planTtl(hit)) continue;
    try { await refreshNetwork(net); refreshed++; } catch (e) { log(`Could not refresh ${net}: ${e.message}`); }
  }
  return refreshed;
}

async function preparePage() {
  pageReadyAt = 0;
  await ensureSession();
  await closePopups(5000);
  pageReadyAt = Date.now();
  log('Data page is ready for the next order');
}
const scheduleReady = () => {
  enqueue(() => preparePage()).catch((e) => log(`Could not get the page ready: ${e.message}`));
};

function parseSiteReply(raw) {
  let text = String(raw || '').trim();
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object') text = String(j.message ?? j.msg ?? text);
  } catch { /* not JSON, that's fine */ }
  const plain = text
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  const receipt =
    /id=["']recharge_id["'][^>]*value=["']?(\d+)/i.exec(raw)?.[1] ||
    /value=["']?(\d+)["']?[^>]*id=["']recharge_id["']/i.exec(raw)?.[1] ||
    null;
  return { plain, receipt };
}

function classify(plain) {
  const low = plain.toLowerCase();
  if (/insufficient/.test(low)) return 'FAILED';
  if (/unsuccessful|failed|\bfail\b|error|invalid|declined/.test(low)) return 'FAILED';
  if (/success/.test(low)) return 'SUCCESS';
  return 'UNKNOWN';
}

async function fillForm({ phone, network, group, plan }) {
  const reuse = pageReadyAt > 0 && Date.now() - pageReadyAt < PAGE_READY_MS && page.url().startsWith(DATA_URL);
  if (reuse) {
    log('Using the data page that is already open and ready');
    await closePopups();
  } else {
    log('Opening the data page...');
    await page.goto(DATA_URL, { waitUntil: 'domcontentloaded' });
    if (page.url().includes('/login')) throw new Error('Session expired (redirected to the login page)');
    await page.waitForSelector('#network_operator');
    const welcome = await closePopups(4000);
    if (welcome) log(`Closed pop-up: "${welcome.slice(0, 70)}..."`);
  }
  pageReadyAt = 0;

  log(`Typing the phone number ${phone}...`);
  await page.waitForSelector('#recipient_account_phone_iud', { visible: true });
  await page.$eval('#recipient_account_phone_iud', (el) => { el.value = ''; });
  await page.type('#recipient_account_phone_iud', phone, { delay: 20 });
  const typed = await page.$eval('#recipient_account_phone_iud', (el) => el.value);
  if (typed !== phone) throw new Error(`The phone field shows "${typed}" instead of "${phone}"`);

  log('Selecting network, service group and plan...');
  await pickOption('network_operator', network);
  await pickOption('service_group', group);
  await pickOption('data_plan', plan);

  await page.waitForFunction(() => !!window.selectedDataPlan);
  const price = await page.$eval('#effectivePrice', (el) => el.value);
  log(`  effective price: N${price}`);

  await page.$eval('#validate_number', (el) => { if (!el.checked) el.click(); });
  log('Form filled');
  return price;
}

async function submitAndRead() {
  await page.evaluate(() => {
    document
      .querySelectorAll('#appStickyFooter, #mobileBottomNav, .app-footer-spacer')
      .forEach((e) => { e.style.display = 'none'; });
  });
  await closePopups();

  let netRaw = null;
  const path = (u) => { try { return new URL(u).pathname; } catch { return u; } };
  const onRequest = (r) => { if (r.method() === 'POST') log(`  -> POST ${path(r.url())} sent`); };
  const onFailed = (r) => { if (r.method() === 'POST') log(`  !! POST ${path(r.url())} FAILED: ${r.failure()?.errorText}`); };
  const onResponse = async (res) => {
    const req = res.request();
    if (req.method() !== 'POST') return;
    log(`  <- POST ${path(res.url())} answered ${res.status()}`);
    if (!res.url().includes('short_queries.php')) return;
    const sent = req.postData() || '';
    if (sent && !sent.includes('product_code')) return;
    try {
      const body = await res.text();
      if (body.trim()) netRaw = body;
    } catch (e) {
      log(`  could not read the purchase reply: ${e.message}`);
    }
  };
  page.on('request', onRequest);
  page.on('requestfailed', onFailed);
  page.on('response', onResponse);

  let clicked = false;
  try {
    log('Clicking Buy Data...');
    await page.$eval('#dataForm button[type="submit"]', (btn) => {
      btn.scrollIntoView({ block: 'center' });
      btn.click();
    });
    clicked = true;
    log(`Buy clicked, waiting up to ${Math.round(BUY_WAIT_MS / 1000)}s for the reply...`);

    const started = Date.now();
    let domText = null;
    let lastNote = started;
    while (Date.now() - started < BUY_WAIT_MS && netRaw === null && domText === null) {
      try {
        domText = await closePopups(1500);
      } catch (e) {
        log(`  (page changed while waiting: ${e.message})`);
        await sleep(1000);
      }
      if (netRaw === null && domText === null && Date.now() - lastNote >= 10000) {
        lastNote = Date.now();
        const state = await page
          .evaluate(() => {
            const b = document.querySelector('#dataForm button[type="submit"]');
            return b ? `${b.disabled ? 'disabled' : 'enabled'} "${b.innerText.replace(/\s+/g, ' ').trim().slice(0, 30)}"` : 'missing';
          })
          .catch(() => 'unknown');
        log(`  still waiting (${Math.round((Date.now() - started) / 1000)}s), page: ${path(page.url())}, button: ${state}`);
      }
    }

    if (netRaw === null && domText === null) {
      await page.screenshot({ path: 'no_response.png' }).catch(() => {});
      return {
        status: 'NO_RESPONSE',
        message: 'No answer came back (screenshot: no_response.png). CHECK your h2sub history before retrying!',
      };
    }

    let plain;
    let receipt = null;
    if (netRaw !== null) {
      ({ plain, receipt } = parseSiteReply(netRaw));
      if (!plain && domText) plain = domText;
    } else {
      plain = domText;
    }
    log(`Site says: ${plain}${receipt ? ` (receipt id ${receipt})` : ''}`);
    const status = classify(plain);
    return { status, message: plain + (receipt ? `\nReceipt ID: ${receipt}` : '') };
  } catch (e) {
    return clicked
      ? { status: 'NO_RESPONSE', message: `Lost contact after clicking Buy (${e.message}). CHECK your h2sub history before retrying!` }
      : { status: 'ERROR', message: e.message };
  } finally {
    page.off('request', onRequest);
    page.off('requestfailed', onFailed);
    page.off('response', onResponse);
  }
}

async function runPurchase(job, dryRun) {
  log(`--- NEW PURCHASE: ${job.phone} (${job.network}/${job.group}/${job.plan}) ---`);

  if (!alive()) {
    try {
      await launchBrowser();
      await ensureSession();
    } catch (e) {
      log(`Could not start the browser: ${e.message}`);
      return { status: 'ERROR', message: `Could not start the browser: ${e.message}` };
    }
  }

  let priceText = null;
  for (const attempt of [1, 2]) {
    try {
      priceText = await fillForm(job);
      break;
    } catch (e) {
      log(`Form fill failed (attempt ${attempt}): ${e.message}`);
      if (attempt === 2) {
        await page?.screenshot({ path: `error_${job.phone}.png` }).catch(() => {});
        if (e.message.includes('#data_plan')) {
          plansCache.delete(job.network);
          refreshNetwork(job.network).catch(() => {});
          return { status: 'ERROR', message: 'That plan is no longer listed on the site. Send *buy* to see the updated list.' };
        }
        return { status: 'ERROR', message: e.message };
      }
      try {
        if (alive()) await ensureSession();
        else { await launchBrowser(); await ensureSession(); }
      } catch (e2) {
        return { status: 'ERROR', message: `Could not recover the session: ${e2.message}` };
      }
    }
  }

  if (job.maxPrice != null) {
    const sitePrice = Number(String(priceText).replace(/[^\d.]/g, ''));
    if (Number.isFinite(sitePrice) && sitePrice > job.maxPrice) {
      log(`Price guard: the site charges N${sitePrice} but the limit is N${job.maxPrice}. Not buying.`);
      scheduleReady();
      return { status: 'PRICE_CHANGED', message: `The site now charges N${sitePrice}, more than the N${job.maxPrice} this order was priced at.` };
    }
  }

  if (dryRun) {
    log('DRY RUN: not clicking Buy');
    scheduleReady();
    return { status: 'DRY_RUN', message: 'Form filled, Buy not clicked' };
  }
  const result = await submitAndRead();
  log(`--- RESULT: ${result.status} - ${String(result.message).replace(/\s+/g, ' ').slice(0, 120)} ---`);
  scheduleReady();
  return result;
}

async function readBalanceJob() {
  if (!alive()) { await launchBrowser(); await ensureSession(); }
  const reuse = pageReadyAt > 0 && Date.now() - pageReadyAt < PAGE_READY_MS && page.url().startsWith(DATA_URL);
  if (!reuse) {
    await page.goto(DATA_URL, { waitUntil: 'domcontentloaded' });
    if (page.url().includes('/login')) throw new Error('Session expired (redirected to the login page)');
  }
  const text = await page.$eval('.balance-amount', (el) => el.textContent).catch(() => null);
  const n = text ? Number(text.replace(/[^\d.]/g, '')) : NaN;
  log(`Wallet balance on the site: ${Number.isFinite(n) ? 'N' + n : 'could not be read'}`);
  return Number.isFinite(n) ? n : null;
}
const getWalletBalance = () => enqueue(readBalanceJob);

const buyJob = (job, dryRun = false) => enqueue(() => runPurchase(job, dryRun));

async function startH2Sub() {
  await enqueue(async () => {
    try {
      await launchBrowser();
      await preparePage();
      log('Logged in and waiting for orders');
    } catch (e) {
      log(`Start-up failed: ${e.message}. It will try again on the next order.`);
    }
  });

  warming = true;
  refreshAllPlans()
    .then((n) => { if (n > 0) scheduleReady(); })
    .catch((e) => log(`Plan warm-up problem: ${e.message}`))
    .finally(() => { warming = false; log('Plan cache is ready'); });

  refreshTimer = setInterval(() => {
    refreshAllPlans({ force: true })
      .then((n) => { if (n > 0) scheduleReady(); })
      .catch((e) => log(`Scheduled plan refresh failed: ${e.message}`));
  }, PLANS_REFRESH_MS);

  keepaliveTimer = setInterval(() => {
    if (pendingJobs > 0) return;
    enqueue(async () => {
      try {
        if (!alive()) await launchBrowser();
        await preparePage();
        log('Keepalive OK (still logged in)');
      } catch (e) {
        log(`Keepalive failed: ${e.message}`);
      }
    });
  }, KEEPALIVE_MS);
}

async function stopH2Sub() {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  if (refreshTimer) clearInterval(refreshTimer);
  await closeBrowser();
}
// ===== H2SUB:END =====

// =====================================================================
//  CONFIG
// =====================================================================
const MONGODB_URI = process.env.MONGODB_URI;
const SESSION_ID = process.env.SESSION_ID || 'main';
const DRY_RUN = process.env.DRY_RUN === '1';
const DEFAULT_PHONE = process.env.DEFAULT_PHONE || '07067479043';
const BRAND_NAME = (process.env.BRAND_NAME || 'VeltraWave').trim();
const SUPPORT_CONTACT = (process.env.SUPPORT_CONTACT || '').trim();
const supportLine = () => `Need help? Contact ${BRAND_NAME} support${SUPPORT_CONTACT ? ': ' + SUPPORT_CONTACT : '.'}`;
const supportLink = () =>
  SUPPORT_CONTACT.startsWith('http') ? SUPPORT_CONTACT : SUPPORT_CONTACT ? `https://wa.me/${SUPPORT_CONTACT.replace(/\D/g, '')}` : null;
const OWNER_IDS = new Set(
  (process.env.OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean)
);

// ===== AVAILABILITY:START =====
const AVAILABLE = String(process.env.AVAILABLE ?? 'true').trim().toLowerCase() === 'true';
console.log(`Service availability: ${AVAILABLE ? 'AVAILABLE (orders enabled)' : 'UNAVAILABLE (browsing plans only)'}`);
const UNAVAILABLE_MSG =
  `⚠️ *${BRAND_NAME}* is currently *not available* for new orders.\n\n` +
  `You can still browse the plans we offer — send *plans* to see them.\n\n` +
  `We will be back shortly. ${supportLine()}`;
// ===== AVAILABILITY:END =====

if (!MONGODB_URI) throw new Error('Set MONGODB_URI in your .env file');
if (!H2_EMAIL || !H2_PASSWORD) throw new Error('Set H2SUB_EMAIL and H2SUB_PASSWORD in your .env file');

// =====================================================================
//  PAYMENTS (Paystack) AND ORDERS
// =====================================================================
// ===== PAY:START =====
const PAYSTACK_SECRET = (process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_SECRETE || process.env.PAYSTACK_SECRET || '').trim();
const PAYSTACK_BASE = process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co';
const PAY_CHANNELS = ['card', 'bank', 'bank_transfer'];
const PAYMENT_WINDOW_MS = Number(process.env.PAYMENT_WINDOW_MIN || 30) * 60 * 1000;
const flag = (name, fallback) => {
  const v = String(process.env[name] ?? fallback).trim().toLowerCase();
  return ['true', '1', 'yes', 'on'].includes(v);
};
const MAIN_MARGIN_ON = flag('MAIN_MARGIN_ON', 'true');
const FEE_COVER_ON = flag('FEE_COVER_ON', 'false');
const MARGIN_PERCENT = Number(process.env.MARGIN_PERCENT || 8);
const MARGIN_MIN = Number(process.env.MARGIN_MIN || 50);
const MARGIN_STEP = Number(process.env.MARGIN_STEP || 25);
const FEE_PERCENT = Number(process.env.FEE_PERCENT || 1.5);
const FEE_FLAT = Number(process.env.FEE_FLAT || 0);
const KEEP_LEADING_DIGIT = flag('KEEP_LEADING_DIGIT', 'true');
const PUBLIC_MODE = flag('PUBLIC_MODE', '0');
const MAX_OPEN_ORDERS = Number(process.env.MAX_OPEN_ORDERS || 3);
const PUBLIC_MSG_LIMIT = Number(process.env.PUBLIC_MSG_LIMIT || 15);
const DEFAULT_EMAIL = (process.env.PAYSTACK_DEFAULT_EMAIL || '').trim();
const POLL_FAST_MS = Number(process.env.PAY_POLL_FAST_MS || 10000);
const POLL_FAST_COUNT = Number(process.env.PAY_POLL_FAST_COUNT || 18);
const POLL_SLOW_MS = Number(process.env.PAY_POLL_SLOW_MS || 30000);
const LATE_PAYMENT_HOURS = 24;
const CHECK_BALANCE = (process.env.CHECK_BALANCE ?? (PAYSTACK_SECRET.startsWith('sk_live_') ? '1' : '0')) === '1';

let ordersColl = null;
let customersColl = null;
let notifyFn = async () => {};
let alertFn = async () => {};
const setPayStores = ({ orders, customers }) => { ordersColl = orders; customersColl = customers; };
const setNotifier = (notify, alert) => { notifyFn = notify; alertFn = alert || (async () => {}); };

const payLog = (m) => console.log(`[${new Date().toLocaleTimeString('en-GB')}] [pay] ${m}`);
const naira = (n) => '₦' + Number(n).toLocaleString('en-NG');
const notifyUser = async (chatId, text) => {
  try { await notifyFn(chatId, text); } catch (e) { payLog(`could not message ${chatId}: ${e.message}`); }
};
const alertOwner = async (text, exceptChatId) => {
  try { await alertFn(text, exceptChatId); } catch (e) { payLog(`could not alert the owner: ${e.message}`); }
};
const channelLabel = (ch) => ({ card: 'card', bank: 'bank', bank_transfer: 'bank transfer' }[ch] || ch || 'Paystack');

async function paystackRequest(method, path, body) {
  const res = await fetch(PAYSTACK_BASE + path, {
    method,
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.status === false) throw new Error(`Paystack ${res.status}: ${json.message || 'request failed
