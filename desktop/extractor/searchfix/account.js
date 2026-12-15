// Mirrors the Extract Queue profile switch without modifying its login flow.
export async function openQueueFromRvsi(page, TARGET_URL, TIMEOUT_MS, GRID_SELECTOR, direct=false) {
    const target = new URL(TARGET_URL);
    if (new URL(page.url()).origin !== target.origin || target.searchParams.get('qid') !== '23656') return;

    const activeAccount = expected => {
        const header = document.querySelector('[id$="pageHeader_tdLinks"]');
        const current = document.querySelector('[id$="currentlyLoggedinn0"]');
        const match = (current?.innerText || header?.innerText || document.body?.innerText || '')
            .match(/^\s*(?:(?:Currently Logged in as:|Skip Navigation Links)\s*)*(RVSI-Outsource|ADS SP2)\s*-/i);
        return match && (!expected || match[1].toLowerCase() === expected) && match[1].toLowerCase();
    };
    const currentAccount = await page.waitForFunction(activeAccount, {timeout: TIMEOUT_MS, polling: 300});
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
    {timeout: TIMEOUT_MS, polling: 300})).asElement();
    console.log('[*] More menu opened. Clicking ADS SP2...');
    // Activate the link without moving outside the More cell and closing the menu.
    await profile.evaluate(link => link.click());
    await page.waitForFunction(activeAccount, {timeout: TIMEOUT_MS, polling: 300}, 'ads sp2');
    if (direct) return;
    console.log('[+] ADS SP2 profile confirmed. Reopening the configured queue...');

    await page.goto(target.href, {waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS});
    await page.waitForFunction(activeAccount, {timeout: TIMEOUT_MS, polling: 300}, 'ads sp2');
    await page.waitForFunction((origin, id, selector) =>
        location.origin === origin && /^\/Queues\.aspx$/i.test(location.pathname) &&
        new URLSearchParams(location.search).get('qid') === id && !!document.querySelector(selector),
    {timeout: TIMEOUT_MS, polling: 300}, target.origin, target.searchParams.get('qid'), GRID_SELECTOR);
}
