const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { chromium } = require('playwright');

function unavailable(message) {
    return Object.assign(new Error(message), { status: 503 });
}

// Xauthority record with FamilyWild and an empty display number. Xtigervnc
// chooses its display atomically via -displayfd after reading this file.
function displayAuthority() {
    const parts = [Buffer.from([0xff, 0xff])];
    for (const field of [Buffer.alloc(0), Buffer.alloc(0), Buffer.from('MIT-MAGIC-COOKIE-1'), randomBytes(16)]) {
        const length = Buffer.alloc(2);
        length.writeUInt16BE(field.length);
        parts.push(length, field);
    }
    return Buffer.concat(parts);
}

function startDisplay(socketPath, authority) {
    const child = spawn('Xtigervnc', [
        '-displayfd', '3', '-geometry', '1280x800', '-depth', '24',
        '-auth', authority, '-nolisten', 'tcp', '-terminate',
        '-rfbport', '-1', '-rfbunixpath', socketPath, '-rfbunixmode', '0600',
        '-SecurityTypes', 'None', '-AcceptCutText=0', '-SendCutText=0'
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    const exited = new Promise(resolve => child.once('close', resolve));
    const ready = new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => reject(unavailable('本机站点显示服务启动超时')), 10000);
        function finish(error, number) {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(number);
        }
        child.once('error', () => finish(unavailable('无法启动 Xtigervnc，请安装 tigervnc-standalone-server')));
        child.once('exit', () => finish(unavailable('本机站点显示服务已退出')));
        child.stdio[3].on('data', chunk => {
            output += chunk;
            if (/^\d+\n$/.test(output)) finish(null, ':' + output.trim());
        });
    });
    return { ready, exited, stop() { child.kill('SIGTERM'); } };
}

async function launchLocalBrowser(loginUrl, onClosed) {
    if (process.platform !== 'linux') throw unavailable('本机站点浏览器需要 Linux 和 Xtigervnc，可在其他系统上配置外部浏览器服务');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-site-'));
    const authority = path.join(dir, 'Xauthority');
    const socketPath = path.join(dir, 'desktop.sock');
    let display;
    let browser;
    let closing;
    function close() {
        if (!closing) closing = Promise.resolve().then(async () => {
            onClosed();
            try {
                await browser?.close();
            } finally {
                display?.stop();
                await display?.exited;
                await fs.rm(dir, { recursive: true, force: true });
            }
        });
        return closing;
    }
    try {
        await fs.writeFile(authority, displayAuthority(), { mode: 0o600 });
        display = startDisplay(socketPath, authority);
        const displayName = await display.ready;
        const systemChrome = '/opt/google/chrome/chrome';
        const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
            (await fs.access(systemChrome).then(() => systemChrome, () => chromium.executablePath()));
        browser = await chromium.launch({
            executablePath, headless: false, chromiumSandbox: true,
            env: { PATH: process.env.PATH, HOME: dir, LANG: process.env.LANG || 'C.UTF-8',
                DISPLAY: displayName, XAUTHORITY: authority, XDG_RUNTIME_DIR: dir },
            args: ['--window-position=0,0', '--window-size=1280,800']
        }).catch(() => { throw unavailable('无法启动本机 Chromium，请检查有界面版本的安装路径和运行账号的浏览器沙箱权限'); });
        const page = await browser.newPage({ viewport: null, acceptDownloads: false, locale: 'zh-CN' });
        const controls = await page.context().newCDPSession(page);
        const { windowId } = await controls.send('Browser.getWindowForTarget');
        // Keep the window accessible while the site loads or reports a network error.
        void page.goto(loginUrl, { waitUntil: 'commit' }).catch(() => {});
        const cleanup = () => { close().catch(() => {}); };
        browser.once('disconnected', cleanup);
        page.once('close', cleanup);
        display.exited.then(cleanup);
        return {
            socketPath, evaluate: (fn, args) => page.evaluate(fn, args), close,
            viewport: (method, params) => controls.send(method, params),
            resize(width, height) {
                return controls.send('Browser.setWindowBounds', {
                    windowId, bounds: { left: 0, top: 0, width, height }
                });
            }
        };
    } catch (error) {
        await close();
        throw error;
    }
}

module.exports = { launchLocalBrowser };
