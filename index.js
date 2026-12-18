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
const HEADLESS = process.env.HEADLESS !== '0'; // HEADLESS=0 shows the window (handy for debugging)
const EXTRA_CHROME_ARGS = (process.env.CHROME_ARGS || '').split(/\s+/).filter(Boolean);
const KEEPALIVE_MS = 6 * 60 * 1000; // reload the data page every 6 minutes while idle (keeps the login alive)
const BUY_WAIT_MS = Number(process.env.BUY_WAIT_MS || 120000); // how long to wait for the purchase reply
const PLANS_STALE_MS = 3 * 60 * 60 * 1000; // plans older than this are refreshed quietly in the background
const PLANS_REFRESH_MS = 3 * 60 * 60 * 1000; // ...and everything is refreshed on this schedule
const PAGE_READY_MS = 9 * 60 * 1000; // a prepared data page is trusted for this long
const OPTION_WAIT_MS = Number(process.env.OPTION_WAIT_MS || 20000); // wait for a dropdown to fill
const NETWORK_KEYS = ['mtn', 'glo', 'etisalat', 'airtel'];
const BLOCK_RESOURCES = process.env.BLOCK_RESOURCES !== '0'; // BLOCK_RESOURCES=0 loads everything
const BLOCKED_HOSTS = [
  'googletagmanager.com', 'google-analytics.com', 'clarity.ms',
  'wisernotify.com', 'doubleclick.net',
  'cdn.ckeditor.com', 'cdn.datatables.net', 'printjs', // heavy scripts the order page does not need
  ...(process.env.BLOCK_HOSTS_EXTRA || '').split(',').map((h) => h.trim()).filter(Boolean),
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toLocaleTimeString('en-GB')}] [h2sub] ${msg}`);

let browser = null;
let page = null;
let queue = Promise.resolve(); // runs one browser job at a time
let pendingJobs = 0;
let keepaliveTimer = null;
let refreshTimer = null;
let pageReadyAt = 0; // when the data page was last made ready (0 = not ready)
let warming = false; // true while the start-up plan refresh is running
let plansPersist = null; // async (snapshot) => saves the plan cache somewhere durable
const plansCache = new Map(); // network -> { at, plans }
const refreshing = new Map(); // network -> promise of the refresh in progress

// Run jobs strictly one after another (a page can only do one thing at a time)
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
  page.setDefaultNavigationTimeout(90000); // the site can be slow from your network

  // Present as normal Chrome instead of "HeadlessChrome"
  const ua = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
  await page.setUserAgent(ua);
  log(`User agent: ${ua}`);

  // Skip images, fonts, media and trackers: less memory and faster pages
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

  // Log every page change and every redirect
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

// Close any visible Bootbox pop-up that has a close button and return its text (null if none).
// waitMs > 0 means "wait up to this long for one to appear".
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

// Make sure we are logged in and sitting on the data page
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

// choice: exact option value, or text matched against option text/value, or a number (1 = first option).
// Waits for the site's JavaScript to fill the dropdown, then fires "change".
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

// ---------- reading the plan list ----------
async function readPlans(network, group) {
  log(`Reading the ${group.toUpperCase()} plans for ${network}...`);
  pageReadyAt = 0; // this job leaves the page in a used state
  await page.goto(DATA_URL, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('/login')) throw new Error('Session expired (redirected to the login page)');
  await page.waitForSelector('#network_operator');
  await closePopups(4000);

  await pickOption('network_operator', network);

  // The group list is filled by the site after the network is chosen. Wait for it, then see if SME is in it.
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('#service_group option[value]:not([value=""])').length > 0,
      { timeout: Math.min(OPTION_WAIT_MS, 12000) }
    );
  } catch {
    log(`  ${network} lists no service groups at all, so there are no ${group.toUpperCase()} plans`);
    return [];
  }
  await sleep(800); // let the list finish filling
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
  await sleep(1200); // let the list finish filling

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

// ---------- plan cache: always answer from memory, refresh quietly in the background ----------
const planTtl = (entry) => (entry.plans.length ? PLANS_STALE_MS : 30 * 60 * 1000); // "no plans" is re-checked sooner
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

// Fetch one network's SME plans from the site and remember them (memory + persistence)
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

// Instant when the plans are remembered. Old plans are still served while a refresh runs behind the scenes.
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
  return { status: 'ready', plans: await refreshNetwork(network) }; // nothing remembered and nothing running: fetch now
}

// One network at a time, so an order that arrives mid-way only waits for the current network
async function refreshAllPlans({ force = false } = {}) {
  let refreshed = 0;
  for (const net of NETWORK_KEYS) {
    const hit = plansCache.get(net);
    if (!force && hit && Date.now() - hit.at <= planTtl(hit)) continue;
    try { await refreshNetwork(net); refreshed++; } catch (e) { log(`Could not refresh ${net}: ${e.message}`); }
  }
  return refreshed;
}

// Open the data page, sign in if needed, dismiss the welcome pop-up, and leave it ready for the next order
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

// ---------- reading the site's answer ----------
// The purchase answer is HTML (a card with the message) or JSON. Turn it into plain text.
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
    const welcome = await closePopups(4000); // the welcome pop-up appears shortly after load
    if (welcome) log(`Closed pop-up: "${welcome.slice(0, 70)}..."`);
  }
  pageReadyAt = 0; // from here on the page is "used"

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

  // Skip the "number does not match network" warning
  await page.$eval('#validate_number', (el) => { if (!el.checked) el.click(); });
  log('Form filled');
  return price;
}

// Clicks Buy exactly once. NEVER call this twice for the same order.
async function submitAndRead() {
  await page.evaluate(() => {
    document
      .querySelectorAll('#appStickyFooter, #mobileBottomNav, .app-footer-spacer')
      .forEach((e) => { e.style.display = 'none'; });
  });
  await closePopups();

  // Primary source of the answer: the purchase request's own reply (works the same headless or visible).
  // Backup: text of a pop-up on screen.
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
    if (sent && !sent.includes('product_code')) return; // some other request, not the purchase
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

  // Only the form-filling is retried. The Buy click happens at most once.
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
          // the remembered plan is not on the site any more: forget this network's list and re-read it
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

  // Price guard: never buy if the site now charges more than the order was priced against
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
  scheduleReady(); // reload the data page in the background so the next order starts instantly
  return result;
}

// Read the h2sub wallet balance shown on the data page (null if it can't be read)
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

// Public helpers used by the WhatsApp part below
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

  // Fill the plan cache for every network (skipped for networks that were remembered recently)
  warming = true;
  refreshAllPlans()
    .then((n) => { if (n > 0) scheduleReady(); }) // the page was used for reading plans, so make it ready again
    .catch((e) => log(`Plan warm-up problem: ${e.message}`))
    .finally(() => { warming = false; log('Plan cache is ready'); });

  refreshTimer = setInterval(() => {
    refreshAllPlans({ force: true })
      .then((n) => { if (n > 0) scheduleReady(); })
      .catch((e) => log(`Scheduled plan refresh failed: ${e.message}`));
  }, PLANS_REFRESH_MS);

  keepaliveTimer = setInterval(() => {
    if (pendingJobs > 0) return; // busy with real work, so the session is obviously in use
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
const DRY_RUN = process.env.DRY_RUN === '1'; // 1 = fill the form but never click Buy
const DEFAULT_PHONE = process.env.DEFAULT_PHONE || '07067479043'; // used when you reply 0 at the phone step
const SUPPORT_CONTACT = (process.env.SUPPORT_CONTACT || '').trim(); // e.g. 2348012345678 or a wa.me link
const supportLine = () => `Need help? Contact ${BRAND_NAME} support${SUPPORT_CONTACT ? ': ' + SUPPORT_CONTACT : '.'}`;
const supportLink = () =>
  SUPPORT_CONTACT.startsWith('http') ? SUPPORT_CONTACT : SUPPORT_CONTACT ? `https://wa.me/${SUPPORT_CONTACT.replace(/\D/g, '')}` : null;
const OWNER_IDS = new Set(
  (process.env.OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean)
);

if (!MONGODB_URI) throw new Error('Set MONGODB_URI in your .env file');
if (!H2_EMAIL || !H2_PASSWORD) throw new Error('Set H2SUB_EMAIL and H2SUB_PASSWORD in your .env file');

// =====================================================================
//  PAYMENTS (Paystack: card, bank transfer, bank/OPay) AND ORDERS
// =====================================================================
// ===== PAY:START =====
const PAYSTACK_SECRET = (process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_SECRETE || process.env.PAYSTACK_SECRET || '').trim();
const PAYSTACK_BASE = process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co';
// OPay is not its own channel on Paystack: it is one of the options inside "bank" (turn Bank on in the dashboard)
const PAY_CHANNELS = ['card', 'bank', 'bank_transfer'];
const PAYMENT_WINDOW_MS = Number(process.env.PAYMENT_WINDOW_MIN || 30) * 60 * 1000;
// ----- PRICING: three switches, each true or false -----
// MAIN_MARGIN_ON true  -> your normal margin (percentage of the site price, rounded, never below MARGIN_MIN)
// FEE_COVER_ON true    -> a smaller margin that only covers Paystack's fee (used when MAIN_MARGIN_ON is false)
// both false           -> customers pay the exact h2sub price
const flag = (name, fallback) => {
  const v = String(process.env[name] ?? fallback).trim().toLowerCase();
  return ['true', '1', 'yes', 'on'].includes(v);
};
const MAIN_MARGIN_ON = flag('MAIN_MARGIN_ON', 'true');
const FEE_COVER_ON = flag('FEE_COVER_ON', 'false');
const MARGIN_PERCENT = Number(process.env.MARGIN_PERCENT || 8);   // main margin, % of the h2sub price
const MARGIN_MIN = Number(process.env.MARGIN_MIN || 50);          // main margin never below this (naira)
const MARGIN_STEP = Number(process.env.MARGIN_STEP || 25);        // main margin rounded to this step
const FEE_PERCENT = Number(process.env.FEE_PERCENT || 1.5);       // Paystack's cut: 217 in -> 213.74 received = 1.5%
const FEE_FLAT = Number(process.env.FEE_FLAT || 0);               // flat part (Paystack waives it below N2,500; set e.g. 100 above that)
// Keep the first digit of the price and its length: 217 may reach 299 at most, 970 may reach 999 at most.
const KEEP_LEADING_DIGIT = flag('KEEP_LEADING_DIGIT', 'true');
const DEFAULT_EMAIL = (process.env.PAYSTACK_DEFAULT_EMAIL || '').trim(); // skip asking for an email (testing)
const POLL_FAST_MS = Number(process.env.PAY_POLL_FAST_MS || 10000); // how often to check for payment at first...
const POLL_FAST_COUNT = Number(process.env.PAY_POLL_FAST_COUNT || 18); // ...for this many checks
const POLL_SLOW_MS = Number(process.env.PAY_POLL_SLOW_MS || 30000); // ...then this often
const LATE_PAYMENT_HOURS = 24; // a payment that shows up after expiry is still honoured for this long
// In live mode, refuse new orders when the h2sub wallet cannot cover them (customers would pay for nothing)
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

// ---------- Paystack API ----------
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
    amount: String(amountKobo), // Paystack wants the smallest unit (kobo)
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

// Paystack signs every webhook: HMAC-SHA512 of the raw body with your secret key
function validSignature(rawBody, header) {
  if (!header || !PAYSTACK_SECRET) return false;
  const expected = createHmac('sha512', PAYSTACK_SECRET).update(rawBody).digest();
  let given;
  try { given = Buffer.from(String(header), 'hex'); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---------- pricing ----------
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
    const ceiling = (leading + 1) * magnitude - 1; // 217 -> 299, 970 -> 999, 1650 -> 1999
    sell = Math.min(sell, Math.max(ceiling, Math.ceil(cost)));
  }
  return { costNaira: cost, sellNaira: sell, marginNaira: sell - cost };
}

// The site's plan names end with ITS price ("500MB 7DAYS - ₦217"). Customers must only ever see YOURS.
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

// ---------- customers ----------
async function getCustomerEmail(chatId) {
  if (DEFAULT_EMAIL) return DEFAULT_EMAIL;
  const c = await customersColl.findOne({ _id: chatId });
  return c?.email || null;
}
const saveCustomerEmail = (chatId, email) =>
  customersColl.replaceOne({ _id: chatId }, { _id: chatId, email, updatedAt: new Date() }, { upsert: true });

// ---------- orders ----------
// Statuses: awaiting_payment -> paid -> delivering -> delivered
//           (side exits: expired, delivery_failed, needs_review)
const newOrderId = () => 'VTU' + Date.now().toString(36).toUpperCase() + randomBytes(2).toString('hex').toUpperCase();
const claim = (id, fromStatuses, set) =>
  ordersColl.findOneAndUpdate(
    { _id: id, status: { $in: fromStatuses } },
    { $set: set },
    { returnDocument: 'after' }
  ); // atomic: only ONE caller can move an order out of a status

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

async function createCheckout(chatId, { net, plan, phone, email }) {
  const { costNaira, sellNaira } = priceFor(plan);
  const now = new Date();
  const order = {
    _id: newOrderId(),
    chatId, email,
    network: net.key, networkName: net.name,
    planValue: plan.value, planLabel: customerLabel(plan),
    phone,
    costNaira, // what h2sub charges us: delivery is refused if the site's price goes above this
    amountKobo: Math.round(sellNaira * 100), // what the customer pays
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

// ---------- confirming a payment (shared by polling, webhook and the "paid" command) ----------
async function flagForReview(order, why) {
  const flagged = await claim(order._id, ['awaiting_payment', 'expired'], { status: 'needs_review', note: why, flaggedAt: new Date() });
  if (!flagged) return;
  payLog(`order ${order._id} needs review: ${why}`);
  await notifyUser(order.chatId, `⚠️ I received a payment for order ${order._id} but something does not add up (${why}). It has been flagged and will be sorted out.`);
  await alertOwner(`Order ${order._id} needs review: ${why}`, order.chatId);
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
  if (!paid) return false; // another path (webhook / polling / command) already handled it
  payLog(`order ${paid._id} PAID via ${channelLabel(v.channel)}`);
  await notifyUser(paid.chatId, `✅ Payment of ${naira(paid.amountKobo / 100)} received (${channelLabel(v.channel)}).\nDelivering your data now, please give it a few seconds... ⏳`);
  await deliver(paid);
  return true;
}

const short = (r) => String(r.message || r.status).replace(/\s+/g, ' ').slice(0, 160);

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
    // the purchase was refused or never started, so nothing was delivered but the customer HAS paid
    await ordersColl.updateOne({ _id: mine._id }, { $set: { status: 'delivery_failed', failedAt: new Date(), deliveryNote: short(result) } });
    payLog(`order ${mine._id} DELIVERY FAILED: ${short(result)}`);
    await notifyUser(mine.chatId,
      `⚠️ Your payment was received but I could not deliver the data right now.\nOrder: ${mine._id}\nYou will be refunded, or the data will be sent once the service is back.`);
    await alertOwner(`PAID but NOT delivered: order ${mine._id} (${mine.planLabel} -> ${mine.phone}, ${naira(mine.amountKobo / 100)}). Reason: ${short(result)}`, mine.chatId);
  } else {
    // UNKNOWN / NO_RESPONSE: the buy button was clicked, so the data MAY have been sent. Never retry automatically.
    await ordersColl.updateOne({ _id: mine._id }, { $set: { status: 'needs_review', flaggedAt: new Date(), deliveryNote: short(result) } });
    payLog(`order ${mine._id} NEEDS REVIEW: ${short(result)}`);
    await notifyUser(mine.chatId,
      `⚠️ I am not sure the data went through for order ${mine._id}. It is being checked. Please do not pay again.`);
    await alertOwner(`CHECK h2sub history: order ${mine._id} (${mine.planLabel} -> ${mine.phone}). Result was ${s}: ${short(result)}`, mine.chatId);
  }
}

async function expireOrder(order) {
  const done = await claim(order._id, ['awaiting_payment'], { status: 'expired', expiredAt: new Date() });
  if (!done) return;
  payLog(`order ${order._id} expired`);
  await notifyUser(order.chatId,
    `⌛ Order ${order._id} expired because no payment arrived in ${Math.round(PAYMENT_WINDOW_MS / 60000)} minutes.\nSend *buy* to start again. If you already paid, send *paid* and I will check.`);
}

// Looks for the payment of one order on Paystack; true when it was found and handled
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
      if (!order || order.status !== 'awaiting_payment') return; // paid, expired or closed elsewhere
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

// Webhook path: never trust the body, ask Paystack directly
async function confirmByReference(reference) {
  const order = await ordersColl.findOne({ references: reference });
  if (!order) return false; // not one of ours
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
      res.writeHead(200); // answer first, Paystack retries anything that is not a 200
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

// ---------- self-ping: keeps a free host (e.g. Render) from falling asleep ----------
// Render's free tier sleeps after ~15 minutes without INBOUND traffic. This pings our own PUBLIC url
// (so the request goes out and back in through Render's router and counts as traffic).
// Set SELF_URL (e.g. https://your-app.onrender.com). On Render, RENDER_EXTERNAL_URL is used automatically.
// Note: a self-ping can only keep the service awake. It cannot wake it once it is already asleep,
// because nothing is running to send it. For that, add an outside pinger (e.g. UptimeRobot) on /health.
const SELF_URL = (process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
const SELF_PING_MS = Math.max(1, Number(process.env.SELF_PING_MIN || 10)) * 60 * 1000; // must stay under 15 minutes
const SELF_PING_ON = (process.env.SELF_PING ?? '1') !== '0'; // SELF_PING=0 turns it off
let selfPingTimer = null;

function startSelfPing() {
  if (!SELF_PING_ON) { payLog('self-ping is OFF (SELF_PING=0)'); return; }
  if (!SELF_URL) { payLog('self-ping skipped: set SELF_URL (or run on Render so RENDER_EXTERNAL_URL exists)'); return; }
  if (selfPingTimer) return;
  const url = `${SELF_URL}/health`;
  const ping = async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      payLog(`self-ping ${res.status}`);
    } catch (e) {
      payLog(`self-ping failed: ${e.message}`);
    }
  };
  selfPingTimer = setInterval(ping, SELF_PING_MS);
  selfPingTimer.unref?.(); // never keeps the process alive on its own
  payLog(`self-ping every ${Math.round(SELF_PING_MS / 60000)} min -> ${url}`);
}
const stopSelfPing = () => { if (selfPingTimer) clearInterval(selfPingTimer); selfPingTimer = null; };

// After a restart: pick up where we left off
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
      deliver(o).catch((e) => payLog(`recovery delivery failed: ${e.message}`)); // paid, purchase not started yet: safe
    } else if (o.status === 'delivering') {
      // we do not know whether the buy button was clicked before the restart, so do NOT retry
      const f = await claim(o._id, ['delivering'], { status: 'needs_review', flaggedAt: new Date(), note: 'restarted while delivering' });
      if (f) {
        await notifyUser(o.chatId, `⚠️ I restarted while sending order ${o._id}. Please do not pay again, it is being checked.`);
        await alertOwner(`CHECK h2sub history: restarted while delivering order ${o._id} (${o.planLabel} -> ${o.phone}).`, o.chatId);
      }
    } else if (o.status === 'expired') {
      await checkOrderPayment(o);
    }
  }
}

// ---------- chat commands: paid / link / orders ----------
async function latestOrder(chatId, statuses) {
  const rows = await ordersColl.find({ chatId, status: { $in: statuses } }).sort({ createdAt: -1 }).limit(1).toArray();
  return rows[0] || null;
}

async function checkPaymentCommand(chatId, send) {
  const o = await latestOrder(chatId, ['awaiting_payment', 'expired']);
  if (!o) return send('You have no order waiting for payment. Send *buy* to start one.');
  await send('Checking your payment... ⏳');
  if (await checkOrderPayment(o)) return; // handleVerified already told the customer
  const fresh = await ordersColl.findOne({ _id: o._id });
  if (fresh && !['awaiting_payment', 'expired'].includes(fresh.status)) return; // changed while we looked
  return send(`No payment received yet for order ${o._id}.\nIf you just paid, wait a minute and send *paid* again. Send *link* for a fresh payment link.`);
}

async function freshLinkCommand(chatId, send) {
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
//  WHATSAPP MENU (numbered choices: network -> plan -> phone -> email -> confirm -> pay)
// =====================================================================
// ===== MENU:START =====
const NETWORKS = [
  { key: 'mtn', name: 'MTN' },
  { key: 'glo', name: 'Glo' },
  { key: 'etisalat', name: '9mobile' },
  { key: 'airtel', name: 'Airtel' },
];
const sessions = new Map(); // chat id -> { step, net, plans, plan, phone, email, expires }
const SESSION_MS = 5 * 60 * 1000; // a half-finished order is forgotten after 5 minutes
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const networkMenu = () =>
  'Choose a network (reply with a number):\n\n' +
  NETWORKS.map((n, i) => `${i + 1}. ${n.name}`).join('\n') +
  `\n${NETWORKS.length + 1}. Contact support\n\nSend *cancel* to stop.`;

const planMenu = (net, plans) =>
  `*${net.name} SME plans* (reply with a number):\n\n` +
  plans.map((p, i) => `${i + 1}. ${customerLabel(p)}`).join('\n') +
  '\n\nSend *cancel* to stop.';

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

// `send(text)` sends a WhatsApp reply to the person who wrote
async function handleCommand(chatId, text, send) {
  const cmd = text.split(/\s+/)[0].toLowerCase();
  let st = sessions.get(chatId);
  if (st && st.expires < Date.now()) { sessions.delete(chatId); st = null; }
  const keep = (s) => { s.expires = Date.now() + SESSION_MS; sessions.set(chatId, s); };

  if (cmd === 'ping') return send('pong');
  if (cmd === 'cancel') {
    sessions.delete(chatId);
    return send('Cancelled. Send *buy* to start again.');
  }
  if (cmd === 'buy' || cmd === 'menu') {
    keep({ step: 'network' });
    return send(networkMenu());
  }
  if (cmd === 'paid') return checkPaymentCommand(chatId, send);
  if (cmd === 'link' || cmd === 'pay') return freshLinkCommand(chatId, send);
  if (cmd === 'orders') return ordersCommand(chatId, send);
  if (!st) return; // not in an order: ignore everything else

  // ---- step 1: network (the last number is "contact support") ----
  if (st.step === 'network') {
    if (pickNumber(text, NETWORKS.length + 1) === NETWORKS.length + 1) {
      sessions.delete(chatId);
      const link = supportLink();
      return send(link ? `${supportLine()}\n${link}` : `${supportLine()}`);
    }
    const net = pickNetwork(text);
    if (!net) return send(`Please reply with a number from 1 to ${NETWORKS.length}, or *cancel*.`);

    // Normally the plans are already remembered and this is instant
    if (!peekPlans(net.key) && !isWarming()) await send(`Loading ${net.name} SME plans... ⏳`);
    let got;
    try {
      got = await getPlans(net.key);
    } catch (e) {
      console.log('[plans error]', e.message);
      return send(`Could not load the plans (${e.message}).\nReply with a network number to try again, or *cancel*.`);
    }
    if (got.status === 'warming') {
      return send(`I'm still getting the ${net.name} plans ready after start-up. Send the network number again in about a minute.`);
    }
    const plans = got.plans;
    if (!plans.length) return send(`No SME plans found for ${net.name}.\n\n${networkMenu()}`);
    keep({ step: 'plan', net, plans });
    return send(planMenu(net, plans));
  }

  // ---- step 2: plan ----
  if (st.step === 'plan') {
    const n = pickNumber(text, st.plans.length);
    if (!n) return send(`Please reply with a number from 1 to ${st.plans.length}, or *cancel*.`);
    const plan = st.plans[n - 1];
    try { priceFor(plan); } catch (e) { return send(`I cannot sell that one right now (${e.message}). Pick another plan.`); }
    keep({ ...st, step: 'phone', plan });
    return send(
      `You picked: *${customerLabel(plan)}*\n\nSend the 11-digit phone number that should receive it.\n` +
      `(Reply *0* to use the test number ${DEFAULT_PHONE}.)`
    );
  }

  // ---- step 3: phone number ----
  if (st.step === 'phone') {
    const phone = text.trim() === '0' ? DEFAULT_PHONE : normalizePhone(text);
    if (!phone) {
      return send('That does not look like a valid number. Send 11 digits starting with 0 (for example 08012345678), or *0* for the test number.');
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

  // ---- step 3b: email (only the first time) ----
  if (st.step === 'email') {
    const email = text.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return send('That does not look like an email address. Please send it again, or *cancel*.');
    await saveCustomerEmail(chatId, email);
    const next = { ...st, step: 'confirm', email };
    keep(next);
    return send(confirmText(next));
  }

  // ---- step 4: confirm -> payment link (the data is sent only after the payment is confirmed) ----
  if (st.step === 'confirm') {
    const t = text.trim();
    if (t === '2') {
      sessions.delete(chatId);
      return send('Cancelled. Send *buy* to start again.');
    }
    if (t !== '1') return send('Reply *1* to confirm or *2* to cancel.');

    sessions.delete(chatId); // consume it first so a second "1" cannot create two orders
    try {
      if (CHECK_BALANCE) {
        const bal = await getWalletBalance().catch(() => null);
        if (bal !== null && bal < st.plan.price) {
          await alertOwner(`Order refused: the h2sub wallet (${naira(bal)}) cannot cover ${stripPrice(st.plan.label)} (site price ${naira(st.plan.price)}). Fund it.`, chatId);
          return send('Sorry, this service is temporarily unavailable. Please try again a little later.');
        }
      }
      await send('Creating your payment link... ⏳');
      const { order, url } = await createCheckout(chatId, { net: st.net, plan: st.plan, phone: st.phone, email: st.email });
      return send(paymentMessage(order, url));
    } catch (e) {
      payLog(`checkout failed: ${e.message}`);
      return send(`Sorry, I could not create the payment link (${e.message}). Please send *buy* to try again.`);
    }
  }
}
// ===== MENU:END =====

// =====================================================================
//  GENTLE SENDING (keeps the account behaving like a person using WhatsApp)
// =====================================================================
// ===== SEND:START =====
const MIN_SEND_GAP_MS = Number(process.env.MIN_SEND_GAP_MS || 1500); // minimum time between two messages we send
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

// One message at a time: spacing, "typing..." indicator, and a pause that grows with the text length.
// Every step has a time limit, so a stuck call cannot block the replies that come after it.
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

// Ignore a chat that sends more than `limit` messages in a minute (a loop or a spammer)
const inbound = new Map();
function tooFast(chatId, limit = 20, windowMs = 60_000) {
  const now = Date.now();
  const recent = (inbound.get(chatId) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  inbound.set(chatId, recent);
  return recent.length > limit;
}

// After downtime WhatsApp can hand over old messages. Do not answer a backlog in one burst.
function isStale(msg, maxAgeSec = 120) {
  const raw = msg.messageTimestamp;
  const ts = raw && typeof raw === 'object' && raw.toNumber ? raw.toNumber() : Number(raw);
  return Number.isFinite(ts) && ts > 0 && Date.now() / 1000 - ts > maxAgeSec;
}
// ===== SEND:END =====

// =====================================================================
//  INCOMING MESSAGES (every message is logged, and so is every reason for skipping one)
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
  // 1) show everything WhatsApp hands us, before any filtering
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

  // 2) decide what to do with each one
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

    // v7 can identify people by @lid; remoteJidAlt (when present) is the other form
    const ids = [jid, msg.key.remoteJidAlt].filter(Boolean);
    const isOwner = ids.some((id) => OWNER_IDS.has(id));

    const text = messageText(msg.message);
    if (!text) { console.log(`[bot] skipped: not a text message (${Object.keys(msg.message).join(', ')})`); continue; }
    console.log(`[bot] message from ${ids.join(' / ')}: "${text.slice(0, 40)}"`);

    const send = (t) => humanSend(sockRef, jid, t);

    // Setup mode: until OWNER_IDS is set, only "whoami" works and tells you what to put in .env
    if (OWNER_IDS.size === 0) {
      if (text.toLowerCase() === 'whoami') await send(`Your ID(s):\n${ids.join('\n')}\n\nPut one in .env as OWNER_IDS=...`);
      else console.log('[bot] ignored: OWNER_IDS is empty (setup mode). Send "whoami", then put your ID in .env and restart.');
      continue;
    }
    if (!isOwner) {
      console.log(`[bot] ignored: not an owner. IDs seen: ${ids.join(', ')} | ${OWNER_IDS.size} owner ID(s) configured. Compare these with OWNER_IDS in .env.`);
      continue; // everyone else: stay silent
    }
    if (tooFast(jid)) { console.log('[bot] too many messages in a minute, ignoring this one'); continue; }

    Promise.resolve().then(() => sockRef.readMessages([msg.key])).catch(() => {}); // blue ticks, like a person who read it

    try {
      await handleCommand(jid, text, send);
    } catch (e) {
      console.log('[command error]', e.message);
      await send('Something went wrong.').catch(() => {});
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

const logger = pino({ level: process.env.BAILEYS_LOG || 'silent' }); // BAILEYS_LOG=warn shows decryption problems
const mongo = await connectMongo();
const collection = mongo.db('whatsapp').collection(`auth_${SESSION_ID}`);
console.log('Connected to MongoDB');
if (process.argv.includes('--reset-session')) {
  await collection.deleteMany({});
  console.log('Saved WhatsApp session CLEARED. A new QR code (or pairing code) will appear: link the device again.');
}

// The plan list is kept in MongoDB too, so a restart can answer menus instantly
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

// Orders and customers live in MongoDB too, so a restart never loses a payment
const ordersCollection = mongo.db('whatsapp').collection('orders');
const customersCollection = mongo.db('whatsapp').collection('customers');
try {
  await ordersCollection.createIndex({ status: 1, createdAt: 1 });
  await ordersCollection.createIndex({ references: 1 });
  await ordersCollection.createIndex({ chatId: 1, createdAt: -1 });
} catch (e) {
  console.log('Could not create the order indexes:', e.message);
}
setPayStores({ orders: ordersCollection, customers: customersCollection });

let sock;
let recovered = false;
let pairingRequested = false;

// Messages the bot starts itself (payment confirmations, delivery results, alerts)
setNotifier(
  (chatId, text) => humanSend(sock, chatId, text),
  async (text, exceptChatId) => {
    const target = [...OWNER_IDS][0]; // one alert is enough, even if you are listed under two IDs
    if (target && !(exceptChatId && OWNER_IDS.has(exceptChatId))) await humanSend(sock, target, `🔔 ${text}`);
  }
);

// Paystack can call us when a payment succeeds (needs a public URL, e.g. on Render). Polling works without it.
const webhookPort = process.env.PORT || process.env.WEBHOOK_PORT;
if (webhookPort) {
  startWebhookServer(Number(webhookPort));
  startSelfPing(); // keeps the host awake by pinging our own /health
}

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
        // link with an 8-character code typed on the phone instead of scanning a QR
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

console.log(
  OWNER_IDS.size
    ? `Owner IDs configured: ${OWNER_IDS.size}`
    : 'No OWNER_IDS set: SETUP MODE. Only "whoami" is answered. Put your ID in .env as OWNER_IDS=... and restart.'
);
await start();
startH2Sub(); // log in to h2sub in the background so the first order is quick

// Keep the process alive if a stray promise rejects (e.g. Chrome closed mid-step)
process.on('unhandledRejection', (e) => console.log('[unhandledRejection]', e?.message || e));

async function shutdown() {
  console.log('\nShutting down (WhatsApp session kept in MongoDB)');
  stopSelfPing();
  await stopH2Sub();
  sock?.end(undefined);
  await mongo.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
