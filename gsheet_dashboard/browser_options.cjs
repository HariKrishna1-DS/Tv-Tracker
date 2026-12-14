const fs = require('fs');
const path = require('path');

function browserOptions(env = process.env, platform = process.platform) {
    const args = ['--start-maximized'];
    if (platform === 'linux') args.push('--disable-dev-shm-usage');
    // Opt in only for container hosts that cannot provide Chromium's sandbox.
    if (platform === 'linux' && env.DATATRACE_CHROME_NO_SANDBOX === 'true') {
        args.push('--no-sandbox', '--disable-setuid-sandbox');
    }
    let executablePath = env.PUPPETEER_EXECUTABLE_PATH;
    if (!executablePath && platform === 'win32') {
        executablePath = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
            .filter(Boolean).flatMap(root => [
                path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
                path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            ]).find(candidate => fs.existsSync(candidate));
    }
    return {
        headless: env.DATATRACE_HEADLESS === 'true' ? true : false,
        defaultViewport: null,
        timeout: Number(env.DATATRACE_TIMEOUT_MS || 120000),
        ...(executablePath ? {executablePath} : {}),
        args,
    };
}

// Some Windows Edge launchers exit successfully before the child browser
// announces itself on stderr. Keep one fresh profile alive across that handoff.
async function waitForEdge(puppeteer, profile, options) {
    const until = Date.now() + Math.min(options.timeout || 30000, 30000);
    const message = 'Edge opened but TV Tracker could not connect. Close the blank test window and retry Preview orders, or choose Chrome in Settings.';
    while (Date.now() < until) {
        let contents;
        try {
            contents = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
        }
        // Only use the loopback endpoint created in this launch's own profile.
        const endpoint = /^([1-9]\d{0,4})\r?\n(\/devtools\/browser\/[0-9a-f-]{36})\s*$/i.exec(contents || '');
        if (endpoint && Number(endpoint[1]) <= 65535) {
            return puppeteer.connect({
                browserWSEndpoint: 'ws://127.0.0.1:' + endpoint[1] + endpoint[2],
                defaultViewport: options.defaultViewport,
            });
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(message);
}

async function launchBrowser(puppeteer, options = browserOptions(), platform = process.platform) {
    if (platform !== 'win32' || path.win32.basename(options.executablePath || '').toLowerCase() !== 'msedge.exe'
        || options.userDataDir || options.pipe) return puppeteer.launch(options);

    const temp = path.resolve(require('node:os').tmpdir());
    const profile = await fs.promises.mkdtemp(path.join(temp, 'tv-tracker-edge-'));
    let cleanup;
    const dispose = () => {
        if (path.dirname(profile) !== temp || !path.basename(profile).startsWith('tv-tracker-edge-')) return;
        return cleanup ||= fs.promises.rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 100})
            .catch(() => console.warn('Could not remove the temporary TV Tracker browser profile.'));
    };
    try {
        let browser;
        try {
            browser = await puppeteer.launch({...options, userDataDir: profile});
        } catch (error) {
            if (!/Failed to launch the browser process:\s*Code:\s*0\b/i.test(error.message)) throw error;
            browser = await waitForEdge(puppeteer, profile, options);
        }
        browser.once('disconnected', dispose);
        // The desktop worker exits immediately after close. Wait for profile cleanup.
        const close = browser.close.bind(browser);
        browser.close = async () => {
            try { await close(); }
            finally { await dispose(); }
        };
        return browser;
    } catch (error) {
        await dispose();
        throw error;
    }
}

module.exports = {browserOptions, launchBrowser};
