const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const puppeteer = require(require.resolve('puppeteer-core', {
    paths: [path.resolve(__dirname, '../desktop/extractor'), __dirname],
}));

// Run the actual scraper against an isolated two-page portal fixture.
(async () => {
    const fullEta = 'ETA: Order has been assigned to the abstractor, and we will ensure completion within SLA.';
    const nextEta = 'ETA: Hello, we apologize for the delay.\nWe will send the complete update shortly.';
    const fullComment = 'Continue - Full review details that are only present in the tooltip.';
    const describedComment = 'Additional comment details including the complete second paragraph.';
    const {browserOptions, launchBrowser} = require('./browser_options.cjs');
    const options = {...browserOptions(), headless: true};
    if (!options.executablePath) options.channel = 'chrome';
    const browser = await launchBrowser(puppeteer, options);
    const originalNewPage = browser.newPage.bind(browser);
    const rvsi = process.argv.includes('--rvsi');
    const target = 'https://portal.fixture.invalid/Queues.aspx?qid=23656';
    let switched = false;
    browser.newPage = async () => {
        const page = await originalNewPage();
        await page.setRequestInterception(true);
        page.on('request', request => {
            const url = new URL(request.url());
            if (rvsi && url.pathname === '/switch') {
                switched = true;
                return request.respond({contentType: 'text/html',
                    body: '<span id="pageHeader_currentlyLoggedinControl_currentlyLoggedinn0">ADS SP2 - Sachin_ADSSearchType</span><a href="/Queues.aspx?qid=23656">All Active and Available Tasks*</a>'});
            }
            if (rvsi && !switched && request.isNavigationRequest()) {
                return request.respond({contentType: 'text/html', body: `
                    <a href="#">More</a>
                    <div>Currently Logged in as:
                      <span id="pageHeader_currentlyLoggedinControl_currentlyLoggedinn0">RVSI-Outsource - Sachin_ADS</span>
                      <span id="pageHeader_currentlyLoggedinControl_currentlyLoggedinn1"
                            onmouseover="document.getElementById(this.id + 'Items').hidden=false">
                        <a href="#">More</a><img alt="Expand More" width="10" height="10">
                      </span>
                      <div id="pageHeader_currentlyLoggedinControl_currentlyLoggedinn1Items" hidden>
                        <a href="/switch">ADS SP2 - Sachin_ADSSearchType</a>
                      </div>
                    </div><h1>Application Error</h1>`});
            }
            return request.respond({contentType: 'text/html', body: `
            <span id="pageHeader_currentlyLoggedinControl_currentlyLoggedinn0">ADS SP2 - Sachin_ADSSearchType</span>
            <table><tr><th>Arrival Time</th><th>Task Status</th></tr><tr><td>outside</td><td>wrong</td></tr></table>
            <form method="POST"><input type="submit" name="refresh" value="Refresh View"></form>
            <div id="ctl00_ContentPlaceHolder1_pnlResults">
              <table><tr><td>Layout only</td></tr></table>
              <table><thead><tr><td>Arrival Time</td><td>Task Status</td><td>OPON</td><td>ETA Comments</td><td>Comment</td><td>Comments</td><td>Product</td><td>SLA Expiration*</td></tr></thead>
                <tbody><tr><td>09/22/2026 01:00 PM</td><td>Available</td><td id="task" title="Open order overview">001</td>
                  <td id="eta" title="${fullEta.replace('assigned to the abstractor,','assigned to the abstractor,&lt;br&gt;')}">ETA: Order has been assigned to the abst.</td>
                  <td><span data-original-title="${fullComment}">Continue - Full review..</span></td>
                  <td title="Unrelated action label that must not become the comment"><span aria-describedby="comment-details">Additional comment..</span></td>
                  <td title="Product details are not a comment"><span id="product">ClientRev..</span></td>
                  <td><span style="color:red">-4h 0m</span></td>
                </tr></tbody>
              </table>
              <button class="rgPageNext" onclick="advance();this.disabled=true">Next</button>
            </div><div id="comment-details" hidden>${describedComment}</div><script>
              window.nextEta=${JSON.stringify(nextEta)};
              function advance(){
                document.getElementById('task').textContent='002';
                const product=document.getElementById('product');
                product.textContent='Legal & Vestin..';
                product.setAttribute('data-original-title','Legal & Vesting');
                const eta=document.getElementById('eta');eta.removeAttribute('title');
                const span=document.createElement('span');span.setAttribute('onmouseover','return Tip('+JSON.stringify(window.nextEta.split(String.fromCharCode(10)).join('<br>'))+')');
                span.textContent='ETA: Hello, we apol..';eta.replaceChildren(span);
              }
            </script>`});
        });
        return page;
    };
    let captured;
    const fakeProcess = {env: {DATATRACE_DESKTOP:'1', PUPPETEER_EXECUTABLE_PATH:options.executablePath || browser.process().spawnfile,
        DATATRACE_USERNAME: 'fixture', DATATRACE_PASSWORD: 'fixture', DATATRACE_TIMEOUT_MS: '30000'}, exitCode: 0};
    try {
        await vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'scrape_datatrace.js'), 'utf8'), {
            __dirname, console, setTimeout, URL, process: fakeProcess,
            require(name) {
                if (name === 'puppeteer-core') return {launch: async () => browser};
                if (name === './sync_config.json') return {queue_url:target,spreadsheet_id:'fixture-sheet'};
                if (name === './browser_options.cjs') return {browserOptions: () => browserOptions(fakeProcess.env, process.platform), launchBrowser: (driver, config) => driver.launch(config)};
                if (name === 'dotenv') return {config() {}};
                if (name === 'fs') return {writeFileSync: (_path, data) => {captured = JSON.parse(data);}};
                return require(name);
            },
        });
        assert.equal(fakeProcess.exitCode, 0);
        assert.equal(switched, rvsi);
        assert.deepEqual(captured.map(row => row.OPON), ['001', '002']);
        assert.equal(captured[0]['Task Status'], 'Available');
        assert.equal(captured[0]['ETA Comments'], fullEta.replace('abstractor, ', 'abstractor,\n'));
        assert.equal(captured[1]['ETA Comments'], nextEta);
        assert.ok(captured.every(row => row.Comment === fullComment));
        assert.ok(captured.every(row => row.Comments === describedComment));
        assert.deepEqual(captured.map(row => row.Product), ['ClientRev..', 'Legal & Vesting']);
        assert.ok(captured.every(row => row['SLA Expiration*'] === '-4h 0m'));
        assert.ok(captured.every(row => row['SLA Expiration Overdue'] === true));
        console.log('PASS: results-panel selection, two-page extraction, complete tooltip comments, and preserved order IDs');
    } finally {
        await browser.close();
    }
})().catch(error => {console.error(error); process.exitCode = 1;});
