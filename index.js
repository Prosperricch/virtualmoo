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
  if (/unsuccessful|not successful|failed|\bfail\b|error|invalid|declined/.test(low)) return 'FAILED';
  if (/success|gifted|has been (sent|credited|delivered|processed)|have (sent|shared|gifted)|credited/.test(low)) return 'SUCCESS';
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
        message: 'No answer came back (screenshot: no_response.png). CHECK your VirtualMoo history before retrying!',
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
      ? { status: 'NO_RESPONSE', message: `Lost contact after clicking Buy (${e.message}). CHECK your VirtualMoo history before retrying!` }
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
const BRAND_NAME = (process.env.BOT_NAME || 'VirtualMoo').trim();
const PARENT_BRAND = (process.env.PARENT_BRAND || 'VeltraWave').trim();
const SUPPORT_CONTACT = (process.env.SUPPORT_CONTACT || '').trim();
const supportLine = () => `Need help? Contact ${BRAND_NAME} support (powered by ${PARENT_BRAND})${SUPPORT_CONTACT ? ': ' + SUPPORT_CONTACT : '.'}`;
const supportLink = () =>
  SUPPORT_CONTACT.startsWith('http') ? SUPPORT_CONTACT : SUPPORT_CONTACT ? `https://wa.me/${SUPPORT_CONTACT.replace(/\D/g, '')}` : null;
const supportTail = () => `\n\n${supportLine()}`;
const helpTail = () => `\n\n${supportLine()}\nSend *buy* to start a new order.`;
const OWNER_IDS = new Set(
  (process.env.OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean)
);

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
// false = maintenance: prices can be viewed, but nothing can be bought
const AVAILABLE = flag('AVAILABLE', 'true');
const UNAVAILABLE_MSG =
  `🛠️ *${BRAND_NAME}*, powered by ${PARENT_BRAND}, is currently not available for purchases (maintenance).\n` +
  `You can still check prices, and we will send you a message when it is available again.`;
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
let contactsColl = null;
let notifyFn = async () => {};
let alertFn = async () => {};
const setPayStores = ({ orders, customers, contacts }) => { ordersColl = orders; customersColl = customers; contactsColl = contacts || null; };
const setNotifier = (notify, alert) => { notifyFn = notify; alertFn = alert || (async () => {}); };

const payLog = (m) => console.log(`[${new Date().toLocaleTimeString('en-GB')}] [pay] ${m}`);
const naira = (n) => '₦' + Number(n).toLocaleString('en-NG');
const buyerLine = (o) => (o && o.buyerPhone ? `\nBuyer: ${o.buyerPhone}` : '');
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
  if (!res.ok || json.status === false) throw new Error(`Paystack ${res.status}: ${json.message || 'request failed'}`);
  return json.data;
}

async function paystackInitialize({ email, amountKobo, reference, metadata }) {
  const d = await paystackRequest('POST', '/transaction/initialize', {
    email,
    amount: String(amountKobo),
    currency: 'NGN',
    reference,
    channels: PAY_CHANNELS,
    metadata,
  });
  return { url: d.authorization_url, reference: d.reference, accessCode: d.access_code };
}

async function paystackVerify(reference) {
  const d = await paystackRequest('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  return { status: d.status, amountKobo: Number(d.amount), currency: d.currency, channel: d.channel, reference: d.reference || reference };
}

function validSignature(rawBody, header) {
  if (!header || !PAYSTACK_SECRET) return false;
  const expected = createHmac('sha512', PAYSTACK_SECRET).update(rawBody).digest();
  let given;
  try { given = Buffer.from(String(header), 'hex'); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function priceFor(plan) {
  const cost = Number(plan.price);
  if (!Number.isFinite(cost) || cost <= 0) throw new Error('this plan has no price on the site');

  let margin = 0;
  if (MAIN_MARGIN_ON) {
    const raw = (cost * MARGIN_PERCENT) / 100;
    const stepped = MARGIN_STEP > 0 ? Math.round(raw / MARGIN_STEP) * MARGIN_STEP : raw;
    margin = Math.max(MARGIN_MIN, stepped);
  } else if (FEE_COVER_ON) {
    margin = cost * (FEE_PERCENT / 100) + FEE_FLAT;
  }
  let sell = Math.ceil(cost + margin);

  if (KEEP_LEADING_DIGIT && (MAIN_MARGIN_ON || FEE_COVER_ON)) {
    const magnitude = 10 ** (String(Math.floor(cost)).length - 1);
    const leading = Math.floor(cost / magnitude);
    const ceiling = (leading + 1) * magnitude - 1;
    sell = Math.min(sell, Math.max(ceiling, Math.ceil(cost)));
  }
  return { costNaira: cost, sellNaira: sell, marginNaira: sell - cost };
}

function stripPrice(label) {
  return String(label)
    .replace(/\s*[-–—:]?\s*\(?\s*(?:₦|NGN\s?|N(?=\s?\d))\s?\d[\d,]*(?:\.\d+)?\s*\)?/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s\-–—:]+$/, '')
    .trim();
}
function customerLabel(plan) {
  const { sellNaira } = priceFor(plan);
  return `${stripPrice(plan.label) || plan.value} - ${naira(sellNaira)}`;
}

async function getCustomerEmail(chatId) {
  if (DEFAULT_EMAIL) return DEFAULT_EMAIL;
  const c = await customersColl.findOne({ _id: chatId });
  return c?.email || null;
}
// Everyone who messages the bot is remembered here, so a broadcast can reach them later.
function recordContact(chatId, phone) {
  if (!contactsColl) return;
  const set = { lastSeen: new Date() };
  if (phone) set.phone = phone;
  contactsColl
    .updateOne({ _id: chatId }, { $set: set, $setOnInsert: { firstSeen: new Date() } }, { upsert: true })
    .catch((e) => console.log('[contacts] could not save:', e.message));
}
const saveCustomerEmail = (chatId, email) =>
  customersColl.replaceOne({ _id: chatId }, { _id: chatId, email, updatedAt: new Date() }, { upsert: true });

const newOrderId = () => 'VTU' + Date.now().toString(36).toUpperCase() + randomBytes(2).toString('hex').toUpperCase();
const claim = (id, fromStatuses, set) =>
  ordersColl.findOneAndUpdate(
    { _id: id, status: { $in: fromStatuses } },
    { $set: set },
    { returnDocument: 'after' }
  );

async function issueLink(order) {
  const reference = `${order._id}-${order.references.length + 1}`;
  const init = await paystackInitialize({
    email: order.email,
    amountKobo: order.amountKobo,
    reference,
    metadata: {
      order_id: order._id,
      phone: order.phone,
      plan: order.planValue,
      custom_fields: [
        { display_name: 'Order', variable_name: 'order_id', value: order._id },
        { display_name: 'Data plan', variable_name: 'plan', value: order.planLabel },
        { display_name: 'Recipient', variable_name: 'recipient', value: order.phone },
      ],
    },
  });
  await ordersColl.updateOne({ _id: order._id }, { $push: { references: reference }, $set: { lastLink: init.url, lastLinkAt: new Date() } });
  order.references.push(reference);
  payLog(`link issued for ${order._id} (${reference})`);
  return init.url;
}

async function createCheckout(chatId, { net, plan, phone, email, buyerPhone }) {
  const { costNaira, sellNaira } = priceFor(plan);
  const now = new Date();
  const order = {
    _id: newOrderId(),
    chatId, email,
    buyerPhone: buyerPhone || null,
    network: net.key, networkName: net.name,
    planValue: plan.value, planLabel: customerLabel(plan),
    phone,
    costNaira,
    amountKobo: Math.round(sellNaira * 100),
    status: 'awaiting_payment',
    references: [],
    dryRun: DRY_RUN,
    createdAt: now,
    expiresAt: new Date(now.getTime() + PAYMENT_WINDOW_MS),
  };
  await ordersColl.insertOne(order);
  let url;
  try {
    url = await issueLink(order);
  } catch (e) {
    await ordersColl.updateOne({ _id: order._id }, { $set: { status: 'cancelled', note: `no payment link: ${e.message}` } });
    throw e;
  }
  payLog(`order ${order._id}: ${net.name} ${plan.value} -> ${phone}, ${naira(sellNaira)}`);
  watchPayment(order._id);
  return { order, url };
}

async function flagForReview(order, why) {
  const flagged = await claim(order._id, ['awaiting_payment', 'expired'], { status: 'needs_review', note: why, flaggedAt: new Date() });
  if (!flagged) return;
  payLog(`order ${order._id} needs review: ${why}`);
  await notifyUser(order.chatId, `⚠️ I received a payment for order ${order._id} but something does not add up (${why}). It has been flagged and will be sorted out.${supportTail()}`);
  await alertOwner(`Order ${order._id} needs review: ${why}${buyerLine(order)}`, order.chatId);
}

async function handleVerified(order, v) {
  if (v.currency && v.currency !== 'NGN') { await flagForReview(order, `unexpected currency ${v.currency}`); return false; }
  if (v.amountKobo < order.amountKobo) {
    await flagForReview(order, `underpaid: received ${naira(v.amountKobo / 100)} of ${naira(order.amountKobo / 100)}`);
    return false;
  }
  const paid = await claim(order._id, ['awaiting_payment', 'expired'], {
    status: 'paid', paidAt: new Date(), paidReference: v.reference, paidChannel: v.channel || null, paidKobo: v.amountKobo,
  });
  if (!paid) return false;
  payLog(`order ${paid._id} PAID via ${channelLabel(v.channel)}`);
  await notifyUser(paid.chatId, `✅ Payment of ${naira(paid.amountKobo / 100)} received (${channelLabel(v.channel)}).\nDelivering your data now, please give it a few seconds... ⏳`);
  await deliver(paid);
  return true;
}

const short = (r) => String(r.message || r.status).replace(/\s+/g, ' ').slice(0, 300);

async function deliver(order) {
  const mine = await claim(order._id, ['paid'], { status: 'delivering', deliveringAt: new Date() });
  if (!mine) return;
  let result;
  try {
    result = await buyJob(
      { phone: mine.phone, network: mine.network, group: 'sme', plan: mine.planValue, maxPrice: mine.costNaira },
      DRY_RUN
    );
  } catch (e) {
    result = { status: 'ERROR', message: e.message };
  }
  const s = result.status;
  if (s === 'SUCCESS' || s === 'DRY_RUN') {
    await ordersColl.updateOne({ _id: mine._id }, { $set: { status: 'delivered', deliveredAt: new Date(), deliveryNote: short(result) } });
    payLog(`order ${mine._id} DELIVERED${s === 'DRY_RUN' ? ' (dry run)' : ''}`);
    await notifyUser(mine.chatId,
      `✅ Done! *${mine.planLabel}* ${s === 'DRY_RUN' ? '(test mode: form filled, nothing was bought) ' : 'was sent '}to *${mine.phone}*.\nOrder: ${mine._id}\n\nSend *buy* for another order.`);
  } else if (s === 'FAILED' || s === 'ERROR' || s === 'PRICE_CHANGED') {
    await ordersColl.updateOne({ _id: mine._id }, { $set: { status: 'delivery_failed', failedAt: new Date(), deliveryNote: short(result) } });
    payLog(`order ${mine._id} DELIVERY FAILED: ${short(result)}`);
    await notifyUser(mine.chatId,
      `⚠️ Your payment was received but I could not deliver the data right now.\nOrder: ${mine._id}\nYou will be refunded, or the data will be sent once the service is back.${supportTail()}`);
    await alertOwner(`PAID but NOT delivered: order ${mine._id} (${mine.planLabel} -> ${mine.phone}, ${naira(mine.amountKobo / 100)}). Reason: ${short(result)}${buyerLine(mine)}`, mine.chatId);
  } else {
    await ordersColl.updateOne({ _id: mine._id }, { $set: { status: 'needs_review', flaggedAt: new Date(), deliveryNote: short(result) } });
    payLog(`order ${mine._id} NEEDS REVIEW: ${short(result)}`);
    await notifyUser(mine.chatId,
      `⚠️ I am not sure the data went through for order ${mine._id}. It is being checked. Please do not pay again.${supportTail()}`);
    await alertOwner(`CHECK VirtualMoo history: order ${mine._id} (${mine.planLabel} -> ${mine.phone}). Result was ${s}: ${short(result)}${buyerLine(mine)}`, mine.chatId);
  }
}

async function expireOrder(order) {
  const done = await claim(order._id, ['awaiting_payment'], { status: 'expired', expiredAt: new Date() });
  if (!done) return;
  payLog(`order ${order._id} expired`);
  await notifyUser(order.chatId,
    `⌛ Order ${order._id} expired because no payment arrived in ${Math.round(PAYMENT_WINDOW_MS / 60000)} minutes.\nSend *buy* to start again. If you already paid, send *paid* and I will check.`);
}

async function checkOrderPayment(order, errorSeen = new Set()) {
  for (const ref of order.references) {
    try {
      const v = await paystackVerify(ref);
      if (v.status === 'success') return handleVerified(order, v);
    } catch (e) {
      if (!errorSeen.has(ref)) { errorSeen.add(ref); payLog(`check of ${ref}: ${e.message}`); }
    }
  }
  return false;
}

const watching = new Set();
async function watchPayment(orderId) {
  if (watching.has(orderId)) return;
  watching.add(orderId);
  const errorSeen = new Set();
  try {
    for (let i = 0; ; i++) {
      const order = await ordersColl.findOne({ _id: orderId });
      if (!order || order.status !== 'awaiting_payment') return;
      if (Date.now() > new Date(order.expiresAt).getTime()) { await expireOrder(order); return; }
      if (await checkOrderPayment(order, errorSeen)) return;
      await sleep(i < POLL_FAST_COUNT ? POLL_FAST_MS : POLL_SLOW_MS);
    }
  } catch (e) {
    payLog(`watcher for ${orderId} stopped: ${e.message}`);
  } finally {
    watching.delete(orderId);
  }
}

async function confirmByReference(reference) {
  const order = await ordersColl.findOne({ references: reference });
  if (!order) return false;
  const v = await paystackVerify(reference);
  if (v.status !== 'success') return false;
  return handleVerified(order, v);
}

function startWebhookServer(port) {
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) { res.writeHead(200); return res.end('ok'); }
    if (req.method === 'POST' && req.url === '/paystack/webhook') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 1_000_000) { res.writeHead(413); return res.end(); }
        chunks.push(c);
      }
      const raw = Buffer.concat(chunks);
      if (!validSignature(raw, req.headers['x-paystack-signature'])) {
        payLog('webhook rejected: bad signature');
        res.writeHead(401);
        return res.end();
      }
      res.writeHead(200);
      res.end('ok');
      try {
        const evt = JSON.parse(raw.toString('utf8'));
        if (evt.event === 'charge.success' && evt.data?.reference) {
          payLog(`webhook: charge.success ${evt.data.reference}`);
          await confirmByReference(evt.data.reference);
        }
      } catch (e) {
        payLog(`webhook handling failed: ${e.message}`);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, () => payLog(`webhook listening on port ${port} (POST /paystack/webhook)`));
  return server;
}

async function recoverOrders() {
  const since = new Date(Date.now() - LATE_PAYMENT_HOURS * 3600 * 1000);
  const rows = await ordersColl
    .find({ createdAt: { $gt: since }, status: { $in: ['awaiting_payment', 'paid', 'delivering', 'expired'] } })
    .toArray();
  payLog(`recovery: ${rows.length} open order(s)`);
  for (const o of rows) {
    if (o.status === 'awaiting_payment') {
      watchPayment(o._id);
    } else if (o.status === 'paid') {
      deliver(o).catch((e) => payLog(`recovery delivery failed: ${e.message}`));
    } else if (o.status === 'delivering') {
      const f = await claim(o._id, ['delivering'], { status: 'needs_review', flaggedAt: new Date(), note: 'restarted while delivering' });
      if (f) {
        await notifyUser(o.chatId, `⚠️ I restarted while sending order ${o._id}. Please do not pay again, it is being checked.${supportTail()}`);
        await alertOwner(`CHECK VirtualMoo history: restarted while delivering order ${o._id} (${o.planLabel} -> ${o.phone}).${buyerLine(o)}`, o.chatId);
      }
    } else if (o.status === 'expired') {
      await checkOrderPayment(o);
    }
  }
}

async function latestOrder(chatId, statuses) {
  const rows = await ordersColl.find({ chatId, status: { $in: statuses } }).sort({ createdAt: -1 }).limit(1).toArray();
  return rows[0] || null;
}

async function checkPaymentCommand(chatId, send) {
  const o = await latestOrder(chatId, ['awaiting_payment', 'expired']);
  if (!o) return send('You have no order waiting for payment. Send *buy* to start one.');
  await send('Checking your payment... ⏳');
  if (await checkOrderPayment(o)) return;
  const fresh = await ordersColl.findOne({ _id: o._id });
  if (fresh && !['awaiting_payment', 'expired'].includes(fresh.status)) return;
  return send(`No payment received yet for order ${o._id}.\nIf you just paid, wait a minute and send *paid* again. Send *link* for a fresh payment link.`);
}

async function freshLinkCommand(chatId, send) {
  if (!AVAILABLE) return send(`${UNAVAILABLE_MSG}\n\nIf you already paid, send *paid* and I will check.`);
  const o = await latestOrder(chatId, ['awaiting_payment']);
  if (!o) return send('You have no order waiting for payment. Send *buy* to start one.');
  if (Date.now() > new Date(o.expiresAt).getTime()) return send(`Order ${o._id} has expired. Send *buy* to start again.`);
  const url = await issueLink(o);
  watchPayment(o._id);
  return send(`Here is a fresh payment link for order ${o._id} (${naira(o.amountKobo / 100)}):\n\n${url}`);
}

async function ordersCommand(chatId, send) {
  const rows = await ordersColl.find({ chatId }).sort({ createdAt: -1 }).limit(5).toArray();
  if (!rows.length) return send('No orders yet. Send *buy* to start one.');
  return send('Your last orders:\n\n' + rows.map((o) => `${o._id}\n${o.networkName} ${o.planLabel} -> ${o.phone}\n${naira(o.amountKobo / 100)} - *${o.status}*`).join('\n\n'));
}

function paymentMessage(order, url) {
  return (
    `Order ${order._id}\n*${order.networkName}* - ${order.planLabel}\nTo: *${order.phone}*\n` +
    `Amount to pay: *${naira(order.amountKobo / 100)}*\n\n` +
    `Pay securely here (card, bank transfer, or OPay under "Bank"):\n${url}\n\n` +
    `I will confirm here once the payment goes through, then deliver the data (give it a few seconds).\n` +
    `(The order is held for ${Math.round(PAYMENT_WINDOW_MS / 60000)} minutes. Send *paid* to check now, or *link* for a fresh link.)`
  );
}
// ===== PAY:END =====
if (!PAYSTACK_SECRET) throw new Error('Set PAYSTACK_SECRET_KEY (or PAYSTACK_SECRETE) in your .env file');
console.log(`Paystack mode: ${PAYSTACK_SECRET.startsWith('sk_live_') ? 'LIVE (real money)' : 'TEST (no real money)'}`);

// =====================================================================
//  WHATSAPP MENU
// =====================================================================
// ===== MENU:START =====
const NETWORKS = [
  { key: 'mtn', name: 'MTN' },
  { key: 'glo', name: 'Glo' },
  { key: 'etisalat', name: '9mobile' },
  { key: 'airtel', name: 'Airtel' },
];
const sessions = new Map();
const SESSION_MS = 5 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const networkMenu = () =>
  'Choose a network (reply with a number):\n\n' +
  NETWORKS.map((n, i) => `${i + 1}. ${n.name}`).join('\n') +
  `\n${NETWORKS.length + 1}. Contact support\n\nSend *cancel* to stop.`;

const planMenu = (net, plans) =>
  `*${net.name} SME plans* (reply with a number):\n\n` +
  plans.map((p, i) => `${i + 1}. ${customerLabel(p)}`).join('\n') +
  (AVAILABLE
    ? '\n\nSend *cancel* to stop.'
    : '\n\n🛠️ Prices only: buying is not available right now.\nSend *buy* to check another network, or *cancel* to stop.');

function pickNumber(text, max) {
  const n = Number(text.trim());
  return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
}

function pickNetwork(text) {
  const n = pickNumber(text, NETWORKS.length);
  if (n) return NETWORKS[n - 1];
  const t = text.trim().toLowerCase();
  return NETWORKS.find((x) => x.key === t || x.name.toLowerCase() === t) || null;
}

function normalizePhone(text) {
  let d = text.replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('234')) d = '0' + d.slice(3);
  return /^0\d{10}$/.test(d) ? d : null;
}

function confirmText(st) {
  const { sellNaira } = priceFor(st.plan);
  return (
    `Please confirm:\n\n*${st.net.name}* - ${customerLabel(st.plan)}\nTo: *${st.phone}*\n` +
    `Amount to pay: *${naira(sellNaira)}*\n\n1. Confirm and get the payment link\n2. Cancel`
  );
}

const GREETING_WORDS = new Set(['hi', 'hello', 'hey', 'hy', 'hola', 'sup', 'yo', 'start', 'data', 'bundle', 'bundles', 'plans', 'price', 'prices', 'order', 'howfar', 'gm', 'hlo', 'helo']);
const isGreeting = (c) => GREETING_WORDS.has(c) || /^(h+i+|he+y+|he+l+o+|yo+|su+p+)$/.test(c);
const KNOWN_COMMANDS = new Set(['buy', 'menu', 'cancel', 'paid', 'link', 'pay', 'orders', 'help', 'broadcast', 'send', 'stop']);
const UNKNOWN_LIMIT = 3;
const UNKNOWN_RESET_MS = 60 * 60 * 1000;
const unknownMsgs = new Map();

// Outside a menu session, unrecognised messages are ignored. After UNKNOWN_LIMIT of them the person gets
// ONE hint, then silence until they send a real command or stay quiet for an hour.
function noteUnknown(chatId, send) {
  const now = Date.now();
  let e = unknownMsgs.get(chatId);
  if (!e || now - e.last > UNKNOWN_RESET_MS) e = { count: 0, last: now };
  e.count++;
  e.last = now;
  unknownMsgs.set(chatId, e);
  if (e.count === UNKNOWN_LIMIT) {
    return send(`👋 Welcome to *${BRAND_NAME}*, powered by ${PARENT_BRAND}.\nTo buy data, just send *buy*.`);
  }
}

// ---------- Owner broadcast ----------
const BROADCAST_GAP_MIN_MS = Number(process.env.BROADCAST_GAP_MIN_MS || 4000);
const BROADCAST_GAP_MAX_MS = Number(process.env.BROADCAST_GAP_MAX_MS || 8000);
const BROADCAST_PREVIEW_MS = 10 * 60 * 1000;
const pendingBroadcasts = new Map();
let broadcastJob = null;

async function broadcastRecipients() {
  const ids = new Set();
  const add = (rows) => rows.forEach((r) => ids.add(String(r._id)));
  add(await contactsColl.find({}, { projection: { _id: 1 } }).toArray());
  add(await customersColl.find({}, { projection: { _id: 1 } }).toArray());
  return [...ids].filter((id) => id.includes('@') && !id.endsWith('@g.us') && !OWNER_IDS.has(id));
}

async function broadcastCommand(chatId, text, send) {
  if (broadcastJob) return send('A broadcast is already running. Send *stop* to stop it.');
  const message = text.replace(/^\s*\S+\s*/, '').trim();
  if (!message) return send('Send it like this:\n*broadcast* your message here');
  const ids = await broadcastRecipients();
  if (!ids.length) return send('There is nobody to send to yet.');
  pendingBroadcasts.set(chatId, { message, expires: Date.now() + BROADCAST_PREVIEW_MS });
  return send(`📣 Preview (goes to ${ids.length} people):\n\n${message}\n\nReply *send* to send it, or *cancel* to discard.`);
}

async function startBroadcast(chatId, send) {
  const pending = pendingBroadcasts.get(chatId);
  pendingBroadcasts.delete(chatId);
  if (!pending || pending.expires < Date.now()) return send('That broadcast expired. Please send it again.');
  if (broadcastJob) return send('A broadcast is already running. Send *stop* to stop it.');
  const ids = await broadcastRecipients();
  const job = { stop: false };
  broadcastJob = job;
  await send(`📣 Sending to ${ids.length} people, one at a time. Send *stop* to stop it. I will tell you when it is done.`);
  // runs in the background so the bot keeps answering customers meanwhile
  (async () => {
    let ok = 0;
    let failed = 0;
    for (const id of ids) {
      if (job.stop) break;
      try { await notifyFn(id, pending.message); ok++; } catch (e) { failed++; console.log(`[broadcast] failed for ${id}: ${e.message}`); }
      await sleep(BROADCAST_GAP_MIN_MS + Math.random() * Math.max(0, BROADCAST_GAP_MAX_MS - BROADCAST_GAP_MIN_MS));
    }
    broadcastJob = null;
    const left = ids.length - ok - failed;
    await send(`📣 Broadcast ${job.stop ? 'stopped' : 'finished'}: ${ok} sent, ${failed} failed${left > 0 ? `, ${left} not sent` : ''}.`).catch(() => {});
  })().catch((e) => { broadcastJob = null; console.log('[broadcast] error:', e.message); });
}

async function handleCommand(chatId, text, send, isOwner = false, contactPhone = null) {
  const cmd = text.split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9]/g, '');
  let st = sessions.get(chatId);
  if (st && st.expires < Date.now()) { sessions.delete(chatId); st = null; }
  const keep = (s) => { s.expires = Date.now() + SESSION_MS; sessions.set(chatId, s); };
  if (KNOWN_COMMANDS.has(cmd) || (!st && isGreeting(cmd))) unknownMsgs.delete(chatId);

  if (cmd === 'cancel') {
    sessions.delete(chatId);
    if (isOwner && pendingBroadcasts.delete(chatId)) return send('Broadcast cancelled.');
    return send('Cancelled. Send *buy* to start again.');
  }
  if (isOwner && cmd === 'broadcast') return broadcastCommand(chatId, text, send);
  if (isOwner && cmd === 'send' && pendingBroadcasts.has(chatId)) return startBroadcast(chatId, send);
  if (isOwner && cmd === 'stop' && broadcastJob) {
    broadcastJob.stop = true;
    return send('Stopping the broadcast...');
  }
  if (cmd === 'help' && !st) return send(`To buy data, send *buy*.${supportTail()}`);
  if (cmd === 'buy' || cmd === 'menu' || (!st && isGreeting(cmd))) {
    if (!AVAILABLE) {
      // No email needed just to look at prices
      keep({ step: 'network' });
      return send(`${UNAVAILABLE_MSG}\n\n${networkMenu()}`);
    }
    const known = await getCustomerEmail(chatId);
    if (!known) {
      keep({ step: 'email_first' });
      return send(`Welcome to *${BRAND_NAME}*, powered by ${PARENT_BRAND}! 👋\n\nBefore we start, please send your email address (needed for your payment receipt). I will only ask this once.\n\nSend *cancel* to stop.`);
    }
    keep({ step: 'network' });
    return send(networkMenu());
  }
  if (cmd === 'paid') return checkPaymentCommand(chatId, send);
  if (cmd === 'link' || cmd === 'pay') return freshLinkCommand(chatId, send);
  if (cmd === 'orders') return ordersCommand(chatId, send);
  if (!st) return noteUnknown(chatId, send);

  if (st.step === 'email_first') {
    const email = text.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return send('That does not look like an email address. Please send it again (for example name@gmail.com), or *cancel*.');
    await saveCustomerEmail(chatId, email);
    keep({ step: 'network' });
    return send(`Thanks, saved ✅\n\n${networkMenu()}`);
  }

  if (st.step === 'network') {
    if (pickNumber(text, NETWORKS.length + 1) === NETWORKS.length + 1) {
      sessions.delete(chatId);
      const link = supportLink();
      return send(link ? `${supportLine()}\n${link}` : `${supportLine()}`);
    }
    const net = pickNetwork(text);
    if (!net) return send(`Please reply with a number from 1 to ${NETWORKS.length}, or *cancel*.`);

    if (!peekPlans(net.key) && !isWarming()) await send(`Loading ${net.name} SME plans... ⏳`);
    let got;
    try {
      got = await getPlans(net.key);
    } catch (e) {
      console.log('[plans error]', e.message);
      return send(`Could not load the plans (${e.message}).\nReply with a network number to try again, or *cancel*.${supportTail()}`);
    }
    if (got.status === 'warming') {
      return send(`I'm still getting the ${net.name} plans ready after start-up. Send the network number again in about a minute.`);
    }
    const plans = got.plans;
    if (!plans.length) return send(`No SME plans found for ${net.name}.\n\n${networkMenu()}`);
    keep({ step: 'plan', net, plans });
    return send(planMenu(net, plans));
  }

  if (st.step === 'plan') {
    if (!AVAILABLE) return send(`${UNAVAILABLE_MSG}\n\nSend *buy* to check another network, or *cancel* to stop.`);
    const n = pickNumber(text, st.plans.length);
    if (!n) return send(`Please reply with a number from 1 to ${st.plans.length}, or *cancel*.`);
    const plan = st.plans[n - 1];
    try { priceFor(plan); } catch (e) { return send(`I cannot sell that one right now (${e.message}). Pick another plan.`); }
    keep({ ...st, step: 'phone', plan });
    return send(
      `You picked: *${customerLabel(plan)}*\n\nSend the 11-digit phone number that should receive it.` +
      (isOwner ? `\n(Reply *0* to use the test number ${DEFAULT_PHONE}.)` : '')
    );
  }

  if (st.step === 'phone') {
    const phone = isOwner && text.trim() === '0' ? DEFAULT_PHONE : normalizePhone(text);
    if (!phone) {
      return send('That does not look like a valid number. Send 11 digits starting with 0 (for example 08012345678).');
    }
    const email = await getCustomerEmail(chatId);
    if (!email) {
      keep({ ...st, step: 'email', phone });
      return send('Paystack needs an email address for the payment receipt. Please send yours (asked only once).');
    }
    const next = { ...st, step: 'confirm', phone, email };
    keep(next);
    return send(confirmText(next));
  }

  if (st.step === 'email') {
    const email = text.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return send('That does not look like an email address. Please send it again, or *cancel*.');
    await saveCustomerEmail(chatId, email);
    const next = { ...st, step: 'confirm', email };
    keep(next);
    return send(confirmText(next));
  }

  if (st.step === 'confirm') {
    const t = text.trim();
    if (t === '2') {
      sessions.delete(chatId);
      return send('Cancelled. Send *buy* to start again.');
    }
    if (t !== '1') return send('Reply *1* to confirm or *2* to cancel.');

    sessions.delete(chatId);
    try {
      if (!isOwner) {
        const open = await ordersColl.countDocuments({ chatId, status: 'awaiting_payment', expiresAt: { $gt: new Date() } });
        if (open >= MAX_OPEN_ORDERS) {
          return send(`You already have ${open} unpaid order(s) waiting. Please pay one of them (send *link* for the payment link, or *paid* if you already paid) before starting a new one.`);
        }
      }
      if (CHECK_BALANCE) {
        const bal = await getWalletBalance().catch(() => null);
        if (bal !== null && bal < st.plan.price) {
          await alertOwner(`Order refused: the VirtualMoo wallet (${naira(bal)}) cannot cover ${stripPrice(st.plan.label)} (site price ${naira(st.plan.price)}). Fund it.${contactPhone ? `\nBuyer: ${contactPhone}` : ''}`, chatId);
          return send(`Sorry, this service is temporarily unavailable. Please try again a little later.${supportTail()}`);
        }
      }
      await send('Creating your payment link... ⏳');
      const { order, url } = await createCheckout(chatId, { net: st.net, plan: st.plan, phone: st.phone, email: st.email, buyerPhone: contactPhone });
      return send(paymentMessage(order, url));
    } catch (e) {
      payLog(`checkout failed: ${e.message}`);
      return send(`Sorry, I could not create the payment link (${e.message}). Please send *buy* to try again.${supportTail()}`);
    }
  }
}
// ===== MENU:END =====

// =====================================================================
//  GENTLE SENDING
// =====================================================================
// ===== SEND:START =====
const MIN_SEND_GAP_MS = Number(process.env.MIN_SEND_GAP_MS || 1500);
const SEND_TIMEOUT_MS = Number(process.env.SEND_TIMEOUT_MS || 45000);
const PRESENCE_TIMEOUT_MS = 4000;
let sendChain = Promise.resolve();
let lastSendAt = 0;
const sendLog = (m) => console.log(`[${new Date().toLocaleTimeString('en-GB')}] [send] ${m}`);

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function humanSend(sockRef, jid, text) {
  const run = sendChain.then(async () => {
    await sleep(Math.max(0, lastSendAt + MIN_SEND_GAP_MS - Date.now()));
    const started = Date.now();
    sendLog(`-> ${jid}: "${text.replace(/\s+/g, ' ').slice(0, 50)}"`);
    try {
      await withTimeout(sockRef.sendPresenceUpdate('composing', jid), PRESENCE_TIMEOUT_MS, 'typing indicator');
    } catch (e) { sendLog(`(typing indicator skipped: ${e.message})`); }
    await sleep(Math.min(3000, 600 + text.length * 12 + Math.random() * 500));
    try {
      await withTimeout(sockRef.sendPresenceUpdate('paused', jid), PRESENCE_TIMEOUT_MS, 'typing indicator');
    } catch { /* not critical */ }
    await withTimeout(sockRef.sendMessage(jid, { text }), SEND_TIMEOUT_MS, 'sending the message');
    lastSendAt = Date.now();
    sendLog(`sent in ${((lastSendAt - started) / 1000).toFixed(1)}s`);
  });
  sendChain = run.catch((e) => { sendLog(`FAILED: ${e.message}`); });
  return run;
}

const inbound = new Map();
function tooFast(chatId, limit = 20, windowMs = 60_000) {
  const now = Date.now();
  const recent = (inbound.get(chatId) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  inbound.set(chatId, recent);
  return recent.length > limit;
}

function isStale(msg, maxAgeSec = 120) {
  const raw = msg.messageTimestamp;
  const ts = raw && typeof raw === 'object' && raw.toNumber ? raw.toNumber() : Number(raw);
  return Number.isFinite(ts) && ts > 0 && Date.now() / 1000 - ts > maxAgeSec;
}
// ===== SEND:END =====

// =====================================================================
//  INCOMING MESSAGES
// =====================================================================
// ===== INBOUND:START =====
function messageText(message) {
  const m =
    message?.ephemeralMessage?.message ||
    message?.viewOnceMessage?.message ||
    message?.documentWithCaptionMessage?.message ||
    message;
  return (m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption || '').trim();
}

async function processUpsert(sockRef, { messages, type }) {
  for (const msg of messages) {
    const key = msg.key || {};
    const ids = [key.remoteJid, key.remoteJidAlt].filter(Boolean);
    const stub = msg.messageStubType;
    console.log(
      `[wa] upsert type=${type} from=${ids.join(' / ') || '?'} fromMe=${!!key.fromMe} ` +
      (msg.message ? `content=${Object.keys(msg.message).join(',')}` : 'NO CONTENT') +
      (stub ? ` stub=${stub} ${JSON.stringify(msg.messageStubParameters || [])}` : '')
    );
  }
  if (type !== 'notify') {
    console.log(`[bot] skipped: upsert type is "${type}" (only live "notify" messages are answered)`);
    return;
  }

  for (const msg of messages) {
    if (!msg.message) {
      console.log('[bot] skipped: the message has no readable content (WhatsApp could not decrypt it for this device)');
      continue;
    }
    if (msg.key.fromMe) { console.log('[bot] skipped: sent from the linked account itself'); continue; }
    const jid = msg.key.remoteJid;
    if (!jid) { console.log('[bot] skipped: no sender'); continue; }
    if (jid.endsWith('@g.us')) { console.log('[bot] skipped: group chat'); continue; }
    if (isStale(msg)) { console.log('[bot] skipped: an old message from before a reconnect'); continue; }

    const ids = [jid, msg.key.remoteJidAlt].filter(Boolean);
    const isOwner = ids.some((id) => OWNER_IDS.has(id));

    const text = messageText(msg.message);
    if (!text) { console.log(`[bot] skipped: not a text message (${Object.keys(msg.message).join(', ')})`); continue; }
    console.log(`[bot] message from ${ids.join(' / ')}: "${text.slice(0, 40)}"`);

    const send = (t) => humanSend(sockRef, jid, t);
    const realJid = ids.find((id) => id.endsWith('@s.whatsapp.net'));
    let contactPhone = null;
    if (realJid) {
      const d = realJid.split('@')[0].replace(/\D/g, '');
      contactPhone = d.length === 13 && d.startsWith('234') ? '0' + d.slice(3) : d || null;
    }

    if (!PUBLIC_MODE && !isOwner) {
      console.log(`[bot] ignored: PUBLIC_MODE is off and this is not an owner. IDs seen: ${ids.join(', ')} | ${OWNER_IDS.size} owner ID(s) configured.`);
      continue;
    }
    if (tooFast(jid, isOwner ? 20 : PUBLIC_MSG_LIMIT)) { console.log('[bot] too many messages in a minute, ignoring this one'); continue; }

    recordContact(jid, contactPhone);
    Promise.resolve().then(() => sockRef.readMessages([msg.key])).catch(() => {});

    try {
      await handleCommand(jid, text, send, isOwner, contactPhone);
    } catch (e) {
      console.log('[command error]', e.message);
      await send(`Something went wrong.${helpTail()}`).catch(() => {});
    }
  }
}
// ===== INBOUND:END =====

// =====================================================================
//  WHATSAPP BOT
// =====================================================================
async function connectMongo(maxTries = 5) {
  for (let i = 1; ; i++) {
    const client = new MongoClient(MONGODB_URI);
    try {
      await client.connect();
      return client;
    } catch (e) {
      await client.close().catch(() => {});
      console.log(`MongoDB connect failed (${i}/${maxTries}): ${String(e.message).split('\n')[0]}`);
      if (i >= maxTries) throw e;
      await sleep(5000);
    }
  }
}

const logger = pino({ level: process.env.BAILEYS_LOG || 'silent' });
const mongo = await connectMongo();
const collection = mongo.db('whatsapp').collection(`auth_${SESSION_ID}`);
console.log('Connected to MongoDB');
if (process.argv.includes('--reset-session')) {
  await collection.deleteMany({});
  console.log('Saved WhatsApp session CLEARED. A new QR code (or pairing code) will appear: link the device again.');
}

const cacheCollection = mongo.db('whatsapp').collection('h2sub_cache');
try {
  const saved = await cacheCollection.findOne({ _id: 'plans' });
  if (saved?.value) {
    loadPlansCache(saved.value);
    console.log('Loaded saved plans for:', Object.keys(saved.value).join(', '));
  }
} catch (e) {
  console.log('Could not load the saved plans:', e.message);
}
setPlansPersistence((snapshot) =>
  cacheCollection.replaceOne({ _id: 'plans' }, { _id: 'plans', value: snapshot, savedAt: new Date() }, { upsert: true })
);

const ordersCollection = mongo.db('whatsapp').collection('orders');
const customersCollection = mongo.db('whatsapp').collection('customers');
const contactsCollection = mongo.db('whatsapp').collection('contacts');
try {
  await ordersCollection.createIndex({ status: 1, createdAt: 1 });
  await ordersCollection.createIndex({ references: 1 });
  await ordersCollection.createIndex({ chatId: 1, createdAt: -1 });
} catch (e) {
  console.log('Could not create the order indexes:', e.message);
}
setPayStores({ orders: ordersCollection, customers: customersCollection, contacts: contactsCollection });

let sock;
let recovered = false;
let pairingRequested = false;

setNotifier(
  (chatId, text) => humanSend(sock, chatId, text),
  async (text, exceptChatId) => {
    const target = [...OWNER_IDS][0];
    if (target && !(exceptChatId && OWNER_IDS.has(exceptChatId))) await humanSend(sock, target, `🔔 ${text}`);
  }
);

// =====================================================================
//  SELF-PING (keeps a free Render instance awake)
// =====================================================================
// Render Free spins down a web service after 15 min without INBOUND HTTP traffic.
// This hits our own public /health URL every SELF_PING_MS to reset that timer.
// NOTE: Render may not count self-originated requests as "inbound" — for a hard
// guarantee, ALSO add an external uptime monitor (UptimeRobot / cron-job.org)
// pointing at https://<your-service>.onrender.com/health every 5-10 min.
const SELF_PING_URL =
  (process.env.SELF_PING_URL || '').trim() ||
  (process.env.RENDER_EXTERNAL_URL ? process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '') + '/health' : '') ||
  'https://virtualmoo.onrender.com/health';
const SELF_PING_MS = Math.max(60_000, Number(process.env.SELF_PING_MS || 10 * 60 * 1000));
let selfPingTimer = null;

function startSelfPing() {
  if (selfPingTimer) return;
  if (!SELF_PING_URL) { payLog('self-ping disabled (no SELF_PING_URL / RENDER_EXTERNAL_URL)'); return; }
  payLog(`self-ping every ${Math.round(SELF_PING_MS / 60000)} min -> ${SELF_PING_URL}`);
  selfPingTimer = setInterval(async () => {
    try {
      const r = await fetch(SELF_PING_URL, { signal: AbortSignal.timeout(15000) });
      payLog(`self-ping ${r.status}`);
    } catch (e) {
      payLog(`self-ping failed: ${e.message}`);
    }
  }, SELF_PING_MS);
}
// ===== SELF-PING:END =====

// Paystack can call us when a payment succeeds (needs a public URL, e.g. on Render). Polling works without it.
const webhookPort = process.env.PORT || process.env.WEBHOOK_PORT;
startSelfPing();
if (webhookPort) startWebhookServer(Number(webhookPort));

async function start() {
  const { state, saveCreds } = await useMongoAuthState(collection);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (connection) {
      const why = connection === 'close' ? ` (code ${lastDisconnect?.error?.output?.statusCode}: ${lastDisconnect?.error?.message})` : '';
      console.log(`[wa] connection: ${connection}${why}`);
    }

    if (qr) {
      if (process.env.PAIRING_NUMBER && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(process.env.PAIRING_NUMBER.replace(/\D/g, ''));
          console.log(`Pairing code: ${code}  (WhatsApp > Linked devices > Link a device > Link with phone number instead)`);
        } catch (e) {
          console.log('Could not get a pairing code:', e.message);
        }
      }
      console.log('Scan this QR with WhatsApp > Linked devices (first run only):');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      console.log('WhatsApp connected as', sock.user?.id);
      if (!recovered) {
        recovered = true;
        recoverOrders().catch((e) => console.log('[pay] recovery failed:', e.message));
        if (process.env.NOTIFY_ON_START === '1') {
          const target = [...OWNER_IDS][0];
          if (target) humanSend(sock, target, '✅ The bot is online. Send *buy* to start.').catch((e) => console.log('[bot] start-up message failed:', e.message));
        }
      }
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;

      if (code === DisconnectReason.loggedOut) {
        console.log('Logged out from phone. Clearing saved session, restarting for a new QR...');
        await collection.deleteMany({});
        return start();
      }

      if (code === DisconnectReason.connectionReplaced) {
        console.log('Another instance is using this session. Stop it first.');
        return process.exit(1);
      }

      console.log(`Connection closed (code ${code}). Reconnecting...`);
      setTimeout(start, 2000);
    }
  });

  sock.ev.on('messages.upsert', (upsert) => {
    processUpsert(sock, upsert).catch((e) => console.log('[bot] handler error:', e.message));
  });
}

console.log(`Public mode: ${PUBLIC_MODE ? 'ON (anyone can order)' : 'OFF (owners only)'}`);
console.log(`Availability: ${AVAILABLE ? 'ON (normal)' : 'OFF (maintenance, prices only)'}`);
console.log(
  OWNER_IDS.size
    ? `Owner IDs configured: ${OWNER_IDS.size}`
    : 'No OWNER_IDS set: owner alerts (failed deliveries, reviews) have nowhere to go. Add your ID to OWNER_IDS.'
);
await start();
startH2Sub();

process.on('unhandledRejection', (e) => console.log('[unhandledRejection]', e?.message || e));

async function shutdown() {
  console.log('\nShutting down (WhatsApp session kept in MongoDB)');
  if (selfPingTimer) { clearInterval(selfPingTimer); selfPingTimer = null; }
  await stopH2Sub();
  sock?.end(undefined);
  await mongo.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
