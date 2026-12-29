import { createRequire } from 'node:module';
import { pageCommand } from './lib/page.js';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { browserOptions, launchBrowser } = require('../browser_options.cjs');
const { signIn, readCapture, openQueueFromRvsi } = require('../scrape_datatrace.js');
const { refreshQueue } = require('../refresh_queue.cjs');
const target = process.env.DATATRACE_QUEUE_URL || require('../sync_config.json').queue_url;

// A disconnected Edge process can leave Page.isClosed() false even though
// Puppeteer has already detached the main frame.
export function pageUsable(page) {
  if (!page) return false;
  try {
    return !page.isClosed?.() && page.browser?.().connected !== false && !page.mainFrame?.().detached;
  } catch { return false; }
}

export function lostPage(error) {
  return /detached frame|frame (?:was |got )?detached|execution context was destroyed|target closed|session closed|connection closed|browser has disconnected|target page, context or browser has been closed/i.test(error?.message || '');
}

export function readFailure(error) {
  if (!lostPage(error)) return error;
  return new Error('The TitleVision page closed or refreshed. Reconnect and preview again. For an interrupted update, check History before continuing.');
}

// A single app-owned browser. A refresh may serve two readers, but a finished
// traversal is never reused as evidence for an approval or verification.
export class PortalSession {
  constructor(headlessOverride) {
    this.headlessOverride = headlessOverride;
  }
  generation = 0;
  readers = new Set();

  disconnected(opening) {
    if (this.opening !== opening) return;
    this.opening = null;
    this.connected = false;
    this.loginPage = this.scanPage = null;
    this.generation++;
  }

  async browser() {
    if (this.closing) await this.closing;
    if (!this.opening) {
      const options = browserOptions();
      if (this.headlessOverride !== undefined) options.headless = this.headlessOverride;
      if (!process.env.DATATRACE_USERNAME || !process.env.DATATRACE_PASSWORD) options.headless = false;
      if (this.headlessOverride === true && options.headless) {
        options.args = options.args.filter(arg => arg !== '--start-maximized');
        options.args.push('--window-size=1920,1080', '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows');
      }
      this.headless = options.headless;
      const opening = launchBrowser(puppeteer, options).then(browser => {
        this.generation++;
        browser.once('disconnected', () => this.disconnected(opening));
        return browser;
      }).catch(error => { this.disconnected(opening); throw error; });
      this.opening = opening;
    }
    return this.opening;
  }

  async page() {
    const browser = await this.browser();
    const page = await browser.newPage();
    if (this.headless) await page.setViewport({width: 1920, height: 1080});
    return page;
  }

  async ensureLogin(forCapture = false) {
    if (!forCapture) this.etaInUse = true;
    if (this.connected) return;
    if (this.login) { await this.login; return; }
    this.login = (async () => {
      if (!pageUsable(this.loginPage)) this.loginPage = await this.page();
      const page = this.loginPage;
      if (forCapture) this.scanPage = page;
      try {
        await signIn(page, target);
        if (page !== this.loginPage || !pageUsable(page)) throw new Error('TitleVision session closed.');
      } catch (error) {
        if (!pageUsable(page) || lostPage(error)) {
          this.loginPage = null;
          await page.close().catch(() => {});
        }
        throw readFailure(error);
      }
      this.connected = true;
      this.generation++;
      this.loginPage = null;
      if (forCapture) return page;
      await page.close().catch(() => {});
    })().finally(() => { this.login = null; });
    return this.login;
  }

  async navigate(page, url) {
    try {
      await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 45000});
    } catch (error) {
      if (/net::ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED|INTERNET_DISCONNECTED|TIMED_OUT)\b/.test(error.message)) {
        throw Object.assign(new Error('The TitleVision connection was interrupted. Check your network and preview again.'), {code:'TV_NETWORK_LOSS'});
      }
      throw error;
    }
    if (page.url() !== url) {
      this.connected = false;
      const destination = new URL(page.url());
      if ((destination.origin === 'https://login.datatracetitle.com' && destination.pathname.endsWith('/oauth2/v2.0/authorize')) ||
          (destination.origin === 'https://tv.datatracetitle.com' && destination.pathname.toLowerCase() === '/login.aspx')) {
        throw Object.assign(new Error('Your TitleVision session expired. Sign in and preview again.'), {code:'TV_SIGN_IN_REQUIRED'});
      }
      throw new Error('TitleVision redirected the page. Reconnect and preview again.');
    }
  }

  async prepareClarificationQueue(page) {
    // A signed-in queue can initially contain only the Refresh View form.
    // Use a timed poll so a hidden window never depends on animation frames.
    await page.waitForFunction(() => /You are currently logged in as\s+/i.test(document.body?.innerText || ''),
      {timeout:30000, polling:250});
    const refresh = await page.$('input[value="Refresh View"]');
    if (refresh && await refresh.evaluate(button => !button.disabled && !!button.getClientRects().length &&
        !document.querySelector('#btnPopCancelOk')?.getClientRects().length)) {
      await refreshQueue(page, '#ctl00_ContentPlaceHolder1_pnlResults', 45000, {polling:250, allowEmpty:true});
    }
  }

  async open(url) {
    this.etaInUse = true;
    // Electron validates the destination again before handing off to the default browser.
    if (this.headless ?? (browserOptions().headless && process.env.DATATRACE_USERNAME && process.env.DATATRACE_PASSWORD)) return {url};
    const page = await this.page();
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    await page.bringToFront();
    return true;
  }

  async captureRows() {
    this.cancelled = false;
    try {
      const result = await this.scan('capture');
      if (this.cancelled) throw new Error('Capture cancelled.');
      return result.rows;
    } finally {
      this.cancelled = false;
    }
  }

  cancelCapture() {
    this.cancelled = true;
    if (this.readers.size === 1 && this.readers.has('capture')) this.scanPage?.close().catch(() => {});
  }

  async scan(reader) {
    if (reader === 'preview') this.etaInUse = true;
    this.readers.add(reader);
    try {
      if (!this.scanning) {
        this.scanning = this.traverse().finally(() => { this.scanning = null; });
      }
      return await this.scanning;
    } finally {
      this.readers.delete(reader);
    }
  }

  async traverse() {
    let page, evidenceError;
    const pages = [];
    try {
      page = await this.ensureLogin(true);
      if (!page) {
        page = await this.page();
        this.scanPage = page;
        await this.navigate(page, target);
        await openQueueFromRvsi(page, target);
      }
      const rows = await readCapture(page, undefined, async current => {
        if (this.cancelled && this.readers.size === 1 && this.readers.has('capture')) throw new Error('Capture cancelled.');
        // Optional ETA evidence must never reject a valid tracker capture.
        if (evidenceError) return;
        if (!this.readers.has('preview')) {
          // A preview joining after page one must read afresh, never use incomplete evidence.
          evidenceError = new Error('The capture already started reading rows.');
          return;
        }
        try {
          if (!await current.$('#ctl00_ContentPlaceHolder1_rdgTaskSummary_ctl00')) throw new Error('Different grid');
          pages.push(await current.mainFrame().isolatedRealm().evaluate(pageCommand, 'queue'));
        } catch (error) { evidenceError = error; }
      });
      return { rows, pages: evidenceError ? null : pages };
    } catch (error) {
      this.connected = false;
      throw error;
    } finally {
      this.scanPage = null;
      await page?.close().catch(() => {});
      if (!this.etaInUse) await this.close().catch(() => {});
    }
  }

  async previewPages(url) {
    if (url !== target) return null;
    // Some views have only the Pace grid, or a valid empty queue.
    try { return (await this.scan('preview')).pages; }
    catch (error) {
      if (lostPage(error) || ['TV_NETWORK_LOSS','TV_SIGN_IN_REQUIRED'].includes(error.code)) throw error;
      return null;
    }
  }

  close() {
    if (this.closing) return this.closing;
    if (!this.opening) return Promise.resolve();
    const opening = this.opening;
    this.closing = opening.then(browser => browser.close()).finally(() => {
      this.disconnected(opening);
      this.closing = null;
      this.etaInUse = false;
    });
    return this.closing;
  }
}

export const session = new PortalSession();
