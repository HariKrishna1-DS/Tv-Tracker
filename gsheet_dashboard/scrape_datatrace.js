const puppeteer = require(process.env.DATATRACE_DESKTOP === '1' ? 'puppeteer-core' : 'puppeteer');
const fs = require('fs');
const path = require('path');
const { browserOptions, launchBrowser } = require('./browser_options.cjs');
const {refreshQueue} = require('./refresh_queue.cjs');

require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const config = require('./sync_config.json');
const TARGET_URL = process.env.DATATRACE_QUEUE_URL || config.queue_url;
const USERNAME = process.env.DATATRACE_USERNAME;
const PASSWORD = process.env.DATATRACE_PASSWORD;
const TIMEOUT_MS = Number(process.env.DATATRACE_TIMEOUT_MS || 120000);
const GRID_SELECTOR = '#ctl00_ContentPlaceHolder1_pnlResults';

async function openQueueFromRvsi(page, TARGET_URL) {
    const target = new URL(TARGET_URL);
    if (new URL(page.url()).origin !== target.origin || target.searchParams.get('qid') !== '23656') return;

    const activeAccount = expected => {
        const header = document.querySelector('[id$="pageHeader_tdLinks"]');
        const current = document.querySelector('[id$="currentlyLoggedinn0"]');
        const match = (current?.innerText || header?.innerText || document.body?.innerText || '')
            .match(/^\s*(?:(?:Currently Logged in as:|Skip Navigation Links)\s*)*(RVSI-Outsource|ADS SP2)\s*-/i);
        return match && (!expected || match[1].toLowerCase() === expected) && match[1].toLowerCase();
    };
    const currentAccount = await page.waitForFunction(activeAccount, {timeout: TIMEOUT_MS});
    if (await currentAccount.jsonValue() === 'ads sp2') return;

    console.log('[*] RVSI profile detected. Switching to ADS SP2...');
    const more = await page.waitForSelector('[id$="currentlyLoggedinn1"] img[alt="Expand More"]',
        {visible: true, timeout: TIMEOUT_MS});
    await more.click();
    // Trigger the menu cell's mouseover handler even if the pointer already
    // landed on the control or the click caused the menu to close.
    await more.evaluate(arrow => {
        const cell = arrow.closest('[id$="currentlyLoggedinn1"]');
        cell.dispatchEvent(new MouseEvent('mouseover', {bubbles: true, view: window}));
    });
    const profile = (await page.waitForFunction(() =>
        [...document.querySelectorAll('a')].find(link =>
            /^ADS SP2\s*-/i.test(link.textContent.trim()) &&
            link.getClientRects().length && getComputedStyle(link).visibility === 'visible'),
    {timeout: TIMEOUT_MS})).asElement();
    console.log('[*] More menu opened. Clicking ADS SP2...');
    // Activate the link without moving outside the More cell and closing the menu.
    await profile.evaluate(link => link.click());
    await page.waitForFunction(activeAccount, {timeout: TIMEOUT_MS}, 'ads sp2');
    console.log('[+] ADS SP2 profile confirmed. Reopening the configured queue...');

    await page.goto(target.href, {waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS});
    await page.waitForFunction(activeAccount, {timeout: TIMEOUT_MS}, 'ads sp2');
    await page.waitForFunction((origin, id, selector) =>
        location.origin === origin && /^\/Queues\.aspx$/i.test(location.pathname) &&
        new URLSearchParams(location.search).get('qid') === id && !!document.querySelector(selector),
    {timeout: TIMEOUT_MS}, target.origin, target.searchParams.get('qid'), GRID_SELECTOR);
}
async function signIn(page, TARGET_URL, stage = () => {}) {
    stage("opening the portal");
    console.log(`[*] Navigating to: ${TARGET_URL}`);
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS }).catch(e => {
        console.log("[!] Navigation load notice:", e.message);
    });

    await page.waitForNetworkIdle({idleTime:750,timeout:Math.min(TIMEOUT_MS,10000)}).catch(()=>{});

    // Check for Azure B2C (#signInName) or ASP.NET login inputs
    let usernameSelector = '#signInName';
    let passwordSelector = '#password';
    let submitSelector = '#next';

    stage("portal login");
    console.log("[*] Checking for login inputs...");
    await page.waitForFunction(grid => document.querySelector(`#signInName, #txtUserName, [name*="UserName"], ${grid}`) ||
        /Currently Logged in as:\s*RVSI-Outsource/i.test(document.body?.innerText || ''),
    {timeout: TIMEOUT_MS}, GRID_SELECTOR).catch(() => {});

    if (!await page.$(usernameSelector)) {
        if (await page.$('#txtUserName')) {
            usernameSelector = '#txtUserName';
            passwordSelector = '#txtPassword';
            submitSelector = '#btnSignIn';
        } else if (await page.$('[name*="UserName"]')) {
            usernameSelector = '[name*="UserName"]';
            passwordSelector = '[name*="Password"]';
            submitSelector = '[name*="Sign"], [name*="Login"], button[type="submit"]';
        }
    }

    const userElem = await page.$(usernameSelector);
    if (userElem && (!USERNAME || !PASSWORD)) {
        throw new Error('Sign in to TitleVision in the browser that opened. Once the queue loads, choose Preview orders or Connect again.');
    }
    if (userElem) {
        const login = new URL(page.url());
        const portal = new URL(TARGET_URL);
        const titleVisionLogin = portal.origin === 'https://tv.datatracetitle.com' &&
            login.origin === 'https://login.datatracetitle.com' &&
            login.pathname.endsWith('/oauth2/v2.0/authorize') &&
            login.searchParams.getAll('redirect_uri').length === 1 &&
            login.searchParams.get('redirect_uri') === portal.origin + '/Login.aspx';
        const legacyLogin = login.protocol === 'https:' && login.hostname.endsWith('.b2clogin.com');
        if (login.username || login.password || !(login.origin === portal.origin || legacyLogin || titleVisionLogin)) {
            throw new Error('Complete sign-in in the TitleVision browser.');
        }
        // Check the page again inside the same document that receives the fields.
        const fill = await page.evaluate((expected, user, pass, button, name, password) => {
            if (location.href !== expected) return false;
            const usernameField = document.querySelector(user);
            const passwordField = document.querySelector(pass);
            if (!usernameField || !passwordField || !document.querySelector(button)) return false;
            for (const [field, value] of [[usernameField, name], [passwordField, password]]) {
                field.focus();
                field.value = value;
                field.dispatchEvent(new Event('input', { bubbles: true }));
                field.dispatchEvent(new Event('change', { bubbles: true }));
                field.blur();
            }
            return true;
        }, login.href, usernameSelector, passwordSelector, submitSelector, USERNAME, PASSWORD);
        if (!fill) throw new Error('The sign-in page changed. Reconnect to TitleVision.');
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: TIMEOUT_MS }).catch(() => {}),
            page.evaluate((sel, expected) => {
                if (location.href !== expected) throw new Error('The sign-in page changed. Reconnect to TitleVision.');
                document.querySelector(sel).click();
            }, submitSelector, login.href)
        ]);
    } else {
        console.log("[*] No login inputs found or already logged in. Proceeding to target table...");
    }

    // Sign-in can return to Queues.aspx without the configured query ID.
    // Load the requested queue again using the authenticated session.
    if (userElem || page.url() !== TARGET_URL) {
        stage('opening the requested queue after login');
        console.log('[*] Opening the configured queue after sign-in...');
        await page.goto(TARGET_URL, {waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS});
        await page.waitForNetworkIdle({idleTime:750,timeout:Math.min(TIMEOUT_MS,10000)}).catch(()=>{});
    }

    if (new URL(page.url()).origin !== new URL(TARGET_URL).origin || await page.$('#signInName, #txtUserName')) {
        throw new Error('TitleVision sign-in is incomplete. Check your connection settings or finish sign-in in a visible browser.');
    }

    // Scope table discovery and paging to the portal's results panel.
    stage('checking the queue profile');
    await openQueueFromRvsi(page, TARGET_URL);
}

async function readCapture(page, stage = () => {}, observePage) {
    stage("loading the queue grid");

    console.log(`[*] Waiting for queue grid table selector: ${GRID_SELECTOR}...`);
    await page.waitForSelector(GRID_SELECTOR, { visible: true, timeout: TIMEOUT_MS });

    stage('refreshing the queue results');
    console.log('[*] Refreshing current queue results with Refresh View...');
    await refreshQueue(page, GRID_SELECTOR, TIMEOUT_MS);

    // Collect the configured view once its resource and query requests finish.
    // Additional sorting causes an overlapping postback on this portal.
    await page.waitForNetworkIdle({idleTime:750,timeout:Math.min(TIMEOUT_MS,10000)}).catch(()=>{});

    // Locate the queue by its headers, not the first layout table in the panel.
    let tableData = [];
    const seenPages = new Set();
    let expectedRows = null;
    let expectedPages = null;
    for (let pageNumber = 0; ; pageNumber++) {
    if (pageNumber >= 1000) throw new Error('Queue pagination exceeded safety limit.');
    const pager = await page.$eval(GRID_SELECTOR, panel => {
        const match = panel.innerText.match(/([\d,]+)\s+items\s+in\s+([\d,]+)\s+pages/i);
        return match ? {rows: Number(match[1].replace(/,/g, '')), pages: Number(match[2].replace(/,/g, ''))} : null;
    });
    if (pager && expectedRows === null) {
        expectedRows = pager.rows;
        expectedPages = pager.pages;
    } else if (pager && (pager.rows !== expectedRows || pager.pages !== expectedPages)) {
        throw new Error('The queue changed during extraction. Retry to capture every row together.');
    }
    const pageData = await page.evaluate((selector) => {
        const gridContainer = document.querySelector(selector);

        if (!gridContainer) return null;

        const tables = gridContainer.tagName === 'TABLE'
            ? [gridContainer, ...gridContainer.querySelectorAll('table')]
            : [...gridContainer.querySelectorAll('table')];
        const targetTable = tables.find(table => [...table.rows].some(row => {
            const names = [...row.cells].map(cell => cell.textContent.trim().replace(/\s+/g, ' '));
            return names.includes('Arrival Time') && names.includes('Task Status');
        }));

        if (!targetTable) return null;

        const rows = Array.from(targetTable.rows);
        if (!rows.length) return null;

        // Extract column headers from top row / thead
        let headers = [];
        const headerRow = rows.find(row => {
            const names = [...row.cells].map(cell => cell.textContent.trim().replace(/\s+/g, ' '));
            return names.includes('Arrival Time') && names.includes('Task Status');
        });
        if (headerRow) {
            headers = Array.from(headerRow.cells).map(cell => cell.textContent.trim().replace(/\s+/g, ' '));
        }

        function cellValue(cell, column) {
            const key = column.toLowerCase().replace(/[^a-z]/g, '');
            const label = ['product', 'productname', 'taskstatus', 'taskname', 'status'].includes(key);
            const displayed = cell.textContent.trim().replace(/\s+/g, ' ');
            if (label && !/(?:\.{2,}|\u2026)$/.test(displayed)) return displayed;
            if (!label && !['etacomments', 'comment', 'comments'].includes(key)) {
                return displayed;
            }
            // Only use tooltip text that completes the displayed label.
            const clean = value => {
                let text = String(value || '');
                // Tooltip attributes can hold HTML and entity-encoded HTML.
                for (let pass=0; pass<2 && /<\/?[a-z][^>]*>|&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.test(text); pass++) {
                    const template=document.createElement('template');
                    template.innerHTML=text;
                    template.content.querySelectorAll('br').forEach(node=>node.replaceWith('\n'));
                    template.content.querySelectorAll('p,div,li').forEach(node=>node.append('\n'));
                    text=template.content.textContent;
                }
                return text.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').split('\n').map(line=>line.trim()).join('\n').replace(/\n{3,}/g,'\n\n').trim();
            };
            const flat = value => value.replace(/\s+/g, ' ').trim();
            const shown = clean(cell.innerText || cell.textContent);
            const prefix = flat(shown).replace(/[.\u2026]+$/, '').trim().toLowerCase();
            let full = shown;
            const attributes = ['title', 'data-original-title', 'data-bs-original-title', 'data-tooltip', 'data-tooltip-content', 'aria-label'];
            if (label) attributes.push('data-full-text', 'data-full-value', 'data-product-name', 'data-content');
            const selector = attributes.map(name => `[${name}]`).concat('[aria-describedby]','[onmouseover]','[onmouseenter]').join(',');
            for (const node of [cell, ...cell.querySelectorAll(selector)]) {
                const candidates = attributes.map(name => node.getAttribute(name));
                // Read literal tooltip arguments without executing event handlers.
                for (const event of ['onmouseover','onmouseenter']) {
                    const handler=node.getAttribute(event)||'';
                    for (const literal of handler.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)) {
                        candidates.push(literal[2].replace(/\\n/g,'\n').replace(/\\r/g,'\n').replace(/\\(['"\\])/g,'$1'));
                    }
                }
                for (const id of (node.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)) {
                    candidates.push(document.getElementById(id)?.textContent);
                }
                for (const candidate of candidates) {
                    let value = clean(candidate);
                    if (label) {
                        value = flat(value).replace(/^(?:Product(?: Name)?|Task Status|Task Name|Status)\s*:\s*/i, '');
                        if (prefix && value.toLowerCase().startsWith(prefix) && value.length > prefix.length
                            && !/(?:\.{2,}|\u2026)$/.test(value)) return value;
                        continue;
                    }
                    if (value.length > full.length && (!prefix || flat(value).toLowerCase().includes(prefix))) full = value;
                }
            }
            return full;
        }

        const records = [];
        for (const row of rows) {
            // Skip header row and pager row
            if (row === headerRow || row.classList.contains('rgPager') || row.querySelector('th') || row.classList.contains('rgFilterRow')) continue;

            const cells = Array.from(row.cells);
            if (!cells.length || cells.length !== headers.length) continue;

            // Skip if row is pager
            if (row.closest('.rgPager') || cells.some(c => c.classList.contains('rgPagerCell'))) continue;

            const rowObj = {};
            cells.forEach((cell, idx) => {
                const colName = headers[idx] || `Column_${idx + 1}`;
                rowObj[colName] = cellValue(cell, colName);
                if (colName.toLowerCase().replace(/[^a-z]/g, '') === 'slaexpiration') {
                    // Preserve the portal's overdue indicator alongside the displayed deadline.
                    rowObj['SLA Expiration Overdue'] = [cell, ...cell.querySelectorAll('*')].some(node => {
                        const channels = getComputedStyle(node).color.match(/[\d.]+/g)?.map(Number) || [];
                        return channels[0] >= 180 && channels[1] < 100 && channels[2] < 100;
                    });
                }
            });

            if (Object.keys(rowObj).length > 0 && Object.values(rowObj).some(val => val !== "")) {
                records.push(rowObj);
            }
        }
        if (!headers.includes('Arrival Time') || !headers.includes('Task Status')) return null;
        return records;
    }, GRID_SELECTOR);
    if (!pageData || !pageData.length) {
        if (!observePage && process.env.DATATRACE_DIAGNOSTICS_DIR) {
            const folder = process.env.DATATRACE_DIAGNOSTICS_DIR;
            fs.mkdirSync(folder, {recursive: true});
            fs.writeFileSync(path.join(folder, 'results-panel.html'),
                await page.$eval(GRID_SELECTOR, el => el.outerHTML), 'utf8');
            await page.screenshot({path: path.join(folder, 'results-panel.png'), fullPage: true});
        }
        throw new Error(`Queue table missing or empty inside ${GRID_SELECTOR}.`);
    }
    const fingerprint = JSON.stringify(pageData);
    if (seenPages.has(fingerprint)) throw new Error('Queue pagination repeated a page.');
    seenPages.add(fingerprint);
    if (observePage) await observePage(page);
    tableData.push(...pageData);
    console.log(`[+] Queue page ${pageNumber + 1}: ${pageData.length} rows`);
    // The portal leaves Next enabled on its final page. Trust its page count.
    if (expectedPages !== null && pageNumber + 1 >= expectedPages) break;
    const nextSelector = `${GRID_SELECTOR} .rgPageNext`;
    const next = await page.$(nextSelector);
    const enabled = next && await page.evaluate(el =>
        !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
        !el.className.includes('Disabled'), next);
    if (!enabled) break;
    const before = await page.$eval(GRID_SELECTOR, el => el.innerText);
    stage(`moving to queue page ${pageNumber + 2}`);
    const serverSubmit=await page.evaluate(el=>el.type==='submit'&&!!el.name&&!!el.form,next);
    if(serverSubmit){
        // The portal's AJAX submit handler can stall when its script bundle
        // fails. Submit the same enabled pager button through its native form.
        await Promise.all([
            page.waitForNavigation({waitUntil:'domcontentloaded',timeout:TIMEOUT_MS}),
            page.evaluate(el=>{
                const form=el.form;
                const button=document.createElement('input');button.type='hidden';button.name=el.name;button.value=el.value;form.appendChild(button);
                for(const name of ['__EVENTTARGET','__EVENTARGUMENT']){const field=form.elements.namedItem(name);if(field)field.value='';}
                HTMLFormElement.prototype.submit.call(form);
            },next),
        ]);
    }else await next.click();
    await page.waitForFunction((selector, previous) => {
        const grid = document.querySelector(selector);
        return grid && grid.innerText !== previous;
    }, { timeout: TIMEOUT_MS }, GRID_SELECTOR, before);
    await page.waitForNetworkIdle({idleTime:750,timeout:Math.min(TIMEOUT_MS,10000)}).catch(()=>{});
    }

    if (expectedRows !== null && tableData.length !== expectedRows) {
        throw new Error(`Queue extraction captured ${tableData.length} of ${expectedRows} rows. Retry before syncing.`);
    }
    if (tableData && tableData.length > 0) {
        console.log(`[+] Successfully extracted ${tableData.length} queue rows from ${GRID_SELECTOR}!`);

        // Clean up unneeded empty columns (like Column_1) before exporting
        const cleanedData = tableData.map(row => {
            const newRow = {};
            Object.keys(row).forEach(k => {
                if (k && !k.toLowerCase().startsWith('column_1') && k.trim() !== '') {
                    newRow[k] = row[k];
                } else if (row[k] && row[k].trim() !== '') {
                    newRow[k] = row[k];
                }
            });
            return newRow;
        });
        return cleanedData;
    }
    throw new Error('No queue records extracted.');
}

async function main() {
if (!USERNAME || !PASSWORD) {
    console.error('Set DATATRACE_USERNAME and DATATRACE_PASSWORD.');
    process.exit(1);
}

const outputPath = process.env.DATATRACE_OUTPUT_JSON || path.join(__dirname, 'queue_data.json');

    let browser, page;
    let phase = "browser startup";
    const pageErrors = [];
    try {
        const options = browserOptions();
        const headless = options.headless;
        console.log(`[*] Launching Puppeteer Chromium Browser (headless=${headless}, timeout=${TIMEOUT_MS}ms)...`);
        console.log(`[*] Chromium executable: ${options.executablePath || await puppeteer.executablePath()}`);
        browser = await launchBrowser(puppeteer, options);
        console.log('[+] Chromium launched successfully.');

        page = await browser.newPage();
        if (headless) await page.setViewport({width: 1920, height: 1080});
        page.on('pageerror',error=>pageErrors.push(error.message));
        page.on('requestfailed',request=>{try{const url=new URL(request.url());pageErrors.push(`${url.origin}${url.pathname}: ${request.failure()?.errorText}`);}catch{}});
        const stage = name => { phase = name; };
        await signIn(page, TARGET_URL, stage);
        const cleanedData = await readCapture(page, stage);
        fs.writeFileSync(outputPath, JSON.stringify(cleanedData), 'utf8');
    } catch (err) {
        if (process.env.DATATRACE_DIAGNOSTICS_DIR && page) {
            try {
                const folder=process.env.DATATRACE_DIAGNOSTICS_DIR;
                fs.mkdirSync(folder,{recursive:true});
                const details=await page.evaluate(()=>({
                    url:location.origin+location.pathname,
                    title:document.title,
                    summary:document.body.innerText.split('Order Number')[0].slice(0,1000),
                    queueLinks:[...document.querySelectorAll('a')].filter(a=>/Queues|Default Query/.test(a.innerText)).map(a=>({text:a.innerText,href:a.href})),
                    options:[...document.querySelectorAll('input[type="radio"],select')].map(el=>({id:el.id,name:el.name,value:el.value,checked:el.checked})),
                    alerts:[...document.querySelectorAll('[role="alert"],.error,.errorMessage,#errorMessage')].map(el=>el.innerText).filter(Boolean),
                    next:[...document.querySelectorAll('.rgPageNext')].map(el=>({tag:el.tagName,type:el.type,name:el.name,id:el.id,value:el.value,disabled:el.disabled,class:el.className,title:el.title,aria:el.getAttribute('aria-disabled'),onclick:el.getAttribute('onclick')})),
                    pager:[...document.querySelectorAll('.rgPager a')].map(el=>({text:el.innerText,href:el.getAttribute('href'),onclick:el.getAttribute('onclick')})),
                    tables:[...document.querySelectorAll('#ctl00_ContentPlaceHolder1_pnlResults table')].map(el=>({rows:el.rows.length,headers:el.rows[0]?.innerText})),
                }));
                details.phase=phase;
                details.pageErrors=pageErrors;
                let encoded=JSON.stringify(details,null,2);
                for(const secret of [USERNAME,PASSWORD])if(secret)encoded=encoded.split(secret).join('[redacted]');
                fs.writeFileSync(path.join(folder,'portal-error.json'),encoded,'utf8');
                await page.screenshot({path:path.join(folder,'portal-error.png'),fullPage:true});
            }catch{}
        }
        console.error(`[!] Puppeteer Automation Error: ${phase}:`, err.stack || err.message);
        process.exitCode = 1;
    } finally {
        if (browser) await browser.close();
        console.log("[*] Browser closed. Scraping process finished.");
    }
}

if (typeof module !== 'undefined' && module.parent) {
    module.exports = {signIn, readCapture, openQueueFromRvsi};
} else main().catch(err => { console.error(err.stack || err.message); process.exitCode = 1; });
