const assert = require('node:assert/strict');
const {browserOptions, launchBrowser} = require('./browser_options.cjs');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const desktop = browserOptions({}, 'win32');
assert.equal(desktop.headless, false);
assert.equal(desktop.args.includes('--no-sandbox'), false);
assert.equal(browserOptions({}, 'linux').args.includes('--no-sandbox'), false);
const container = browserOptions({DATATRACE_CHROME_NO_SANDBOX:'true', PUPPETEER_EXECUTABLE_PATH:'/usr/bin/chromium'}, 'linux');
assert.equal(container.executablePath, '/usr/bin/chromium');
assert.ok(container.args.includes('--no-sandbox'));
assert.ok(container.args.includes('--disable-dev-shm-usage'));
assert.equal(browserOptions({DATATRACE_CHROME_NO_SANDBOX:'true'}, 'win32').args.includes('--no-sandbox'), false);
assert.equal(browserOptions({DATATRACE_HEADLESS:'false'}, 'win32').headless, false);
assert.equal(browserOptions({DATATRACE_HEADLESS:'true'}, 'win32').headless, true);
console.log('PASS: container browser options and sandboxed desktop defaults');

const edge = {executablePath: 'C:\\Edge\\msedge.exe', defaultViewport: null, timeout: 1000};
const handoff = new Error('Failed to launch the browser process:  Code: 0\nstderr:');

test('Edge handoff waits for a fresh profile and closes the single browser', async () => {
    let profile;
    const target = '/devtools/browser/11111111-2222-3333-4444-555555555555';
    const browser = new EventEmitter();
    browser.close = async () => browser.emit('disconnected');
    const driver = {
        async launch(options) {
            profile = options.userDataDir;
            assert.deepEqual(fs.readdirSync(profile), []);
            setTimeout(() => fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), '45001\r\n' + target), 25);
            throw handoff;
        },
        async connect(options) {
            assert.equal(options.browserWSEndpoint, 'ws://127.0.0.1:45001' + target);
            assert.equal(options.defaultViewport, null);
            return browser;
        }
    };
    const connected = await launchBrowser(driver, edge, 'win32');
    assert.equal(connected, browser);
    await connected.close();
    assert.equal(fs.existsSync(profile), false);
});

test('do not reconnect after a crash or for a caller-owned profile or other browser', async () => {
    const failure = new Error('Failed to launch the browser process: Code: 1');
    let profile;
    await assert.rejects(launchBrowser({async launch(options) {
        profile = options.userDataDir;
        throw failure;
    }}, edge, 'win32'), failure);
    assert.equal(fs.existsSync(profile), false);
    for (const options of [{...edge, userDataDir: 'existing'}, {...edge, executablePath: 'chrome.exe'}]) {
        await assert.rejects(launchBrowser({async launch(actual) {
            assert.equal(options, actual);
            throw handoff;
        }}, options, 'win32'), handoff);
    }
});

test('reject unexpected endpoints without connecting', async () => {
    const driver = {
        async launch(options) {
            fs.writeFileSync(path.join(options.userDataDir, 'DevToolsActivePort'), '1234\n//other-host/path');
            throw handoff;
        },
        async connect() { assert.fail('unexpected connection'); }
    };
    await assert.rejects(launchBrowser(driver, {...edge, timeout: 150}, 'win32'), /Edge opened but/);
});
