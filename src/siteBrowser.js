const { randomUUID } = require('node:crypto');
const { readRuntimeConfig } = require('./config');
const { launchLocalBrowser } = require('./localSiteBrowser');

function failure(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function defineSiteBrowser(declaration) {
    const { loginUrl, check, fetchInPage } = declaration;
    const site = new URL(loginUrl);
    const api = new URL(declaration.apiOrigin || site.origin);
    const validPath = path => typeof path === 'string' && path.startsWith('/') &&
        new URL(path, api).origin === api.origin;
    if (site.protocol !== 'https:' || site.username || site.password || api.protocol !== 'https:' ||
        api.href !== api.origin + '/' || (fetchInPage !== undefined && typeof fetchInPage !== 'function') || !validPath(check?.path) ||
        !Array.isArray(check.truthy) || !check.truthy.length ||
        !check.truthy.every(key => typeof key === 'string' && /^[a-zA-Z]\w*$/.test(key))) throw failure('站点浏览器声明无效');
    const loginCookie = declaration.loginCookie;
    if (loginCookie && (!validPath(loginCookie.path) || new URL(loginCookie.path, site).origin !== site.origin ||
        !['cookie', 'refreshCookie'].includes(loginCookie.field))) throw failure('浏览器 Cookie 配置无效');
    return { saveLogin: declaration.saveLogin === true, loginCookie, loginUrl: site.href, origin: site.origin, apiOrigin: api.origin, apiKey: declaration.apiKey, check, fetchInPage };
}

async function fetchWithCookies(options) {
    const response = await fetch(options.url, {
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(20000)
    });
    return { status: response.status, data: await response.json().catch(() => null),
        credentials: { userAgent: navigator.userAgent, accessToken: null } };
}

// Runs inside the login tab with the selected plugin’s site-specific request.
async function requestInTab(options, send) {
    try {
        if (location.origin !== options.origin) return { wrongSite: true };
        if (new URL(options.url).origin !== options.apiOrigin) return { failed: true };
        const { status, data, credentials } = await send(options);
        if (status === 401) return { authenticated: false };
        if (status < 200 || status >= 300 || !data || typeof data !== 'object') return { checkStatus: status };
        const authenticated = options.truthy.every(key => Object.hasOwn(data, key) && !!data[key]) && data.success !== false;
        if (!authenticated) return { authenticated: false };
        const profile = data.user || data.data || data;
        const label = profile.username || profile.displayName || profile.user_metadata?.display_name;
        const account = typeof label === 'string' ? label.slice(0, 100) : '';
        return { authenticated, account, credentials };
    } catch { return { failed: true }; }
}

// Return only the geometry and keyboard type of visible editors. Field values stay in the site.
function keyboardRegions() {
    const regions = [];
    const scale = window.devicePixelRatio || 1;
    const top = window.screenY + window.outerHeight - window.innerHeight;
    const left = window.screenX;
    function scan(root, x, y, clip) {
        for (const el of root.querySelectorAll('input,textarea,[contenteditable],iframe,label')) {
            const field = el.control || el;
            const rect = el.getBoundingClientRect();
            const box = [Math.max(clip[0], x + rect.left), Math.max(clip[1], y + rect.top),
                Math.min(clip[2], x + rect.right), Math.min(clip[3], y + rect.bottom)];
            if (box[2] <= box[0] || box[3] <= box[1] || regions.length >= 150) continue;
            if (el.tagName === 'IFRAME') {
                if (el.contentDocument) scan(el.contentDocument, x + rect.left + el.clientLeft, y + rect.top + el.clientTop, box);
                continue;
            }
            const type = field.type || 'text';
            const editor = field.tagName === 'TEXTAREA' || field.tagName === 'INPUT' &&
                ['text','email','number','tel','url','search','password'].includes(type);
            if (!field.isContentEditable && !editor) continue;
            if (field.disabled || field.readOnly || el.tagName === 'LABEL' && !el.control) continue;
            const hit = root.elementFromPoint((box[0] + box[2]) / 2 - x, (box[1] + box[3]) / 2 - y);
            if (!hit || !el.contains(hit)) continue;
            const mode = field.inputMode || ({email:'email',number:'decimal',tel:'tel',url:'url',search:'search'})[type] || 'text';
            regions.push({ box: box.map((n,i) => Math.round((n + (i % 2 ? top : left)) * scale)),
                mode, password: type === 'password' });
        }
    }
    scan(document, 0, 0, [0, 0, innerWidth, innerHeight]);
    return regions;
}

async function settings(name, readConfig) {
    const browsers = (await readConfig()).siteBrowsers || {};
    const config = browsers[name];
    if (!config) return null;
    const port = config.driverPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535 ||
        Object.values(browsers).filter(item => item?.driverPort === port).length !== 1) {
        throw failure('每个站点需要独立的 WebDriver 端口', 503);
    }
    const vncPort = config.vncPort;
    if (!Number.isInteger(vncPort) || vncPort < 1 || vncPort > 65535 || vncPort === port ||
        Object.values(browsers).filter(item => item?.vncPort === vncPort).length !== 1) {
        throw failure('每个站点需要独立的 VNC 端口', 503);
    }
    return { driver: 'http://127.0.0.1:' + port, vncPort };
}

function createSiteBrowsers({ readConfig = readRuntimeConfig, request = fetch, launchLocal = launchLocalBrowser } = {}) {
    const sessions = new Map();
    const queues = new Map();
    let closed = false;

    function enqueue(name, fn) {
        const task = (queues.get(name) || Promise.resolve()).then(fn);
        const settled = task.catch(() => {});
        queues.set(name, settled);
        settled.then(() => { if (queues.get(name) === settled) queues.delete(name); });
        return task;
    }

    async function command(session, method, path, body) {
        const url = session.driver + '/session' + (session.id ? '/' + encodeURIComponent(session.id) : '') + path;
        let result;
        try {
            const response = await request(url, {
                method, headers: { 'Content-Type': 'application/json' }, redirect: 'error',
                body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45000)
            });
            result = await response.json();
            if (!response.ok || result.value?.error) throw new Error();
        } catch {
            if (result?.value?.error === 'invalid session id') {
                if (sessions.get(session.name) === session) sessions.delete(session.name);
                session.viewer?.abort();
                if (method === 'DELETE') return;
                throw failure('浏览器会话已结束，请重新打开站点浏览器', 409);
            }
            if (path === '/url' && result?.value?.error) throw failure('Chromium 打开站点失败，请检查浏览器服务的网络连接', 502);
            throw failure('站点浏览器连接失败，请检查浏览器服务和 WebDriver 端口', 502);
        }
        return result.value;
    }

    async function end(name) {
        const session = sessions.get(name);
        if (!session) return;
        session.viewer?.abort();
        session.closing = true;
        if (session.local) await session.local.close();
        else await command(session, 'DELETE', '');
        sessions.delete(name);
    }

    function requireOwner(session, owner) {
        if (session?.owner && session.owner !== owner) {
            throw failure('另一个控制台登录正在操作本站点的窗口', 409);
        }
    }

    function openViewer(session, owner) {
        session.viewer?.abort();
        session.viewer = new AbortController();
        session.owner = owner;
        session.started = Date.now();
        session.viewerId = randomUUID();
        return { viewerUrl: '/site-browser/' + session.name + '?view=' + session.viewerId };
    }

    async function start(provider, owner) {
        return enqueue(provider.name, async () => {
            if (closed) throw failure('服务正在关闭', 503);
            const existing = sessions.get(provider.name);
            if (existing) {
                requireOwner(existing, owner);
                if (existing.closing) throw failure('浏览器正在关闭，请稍后重试', 409);
                try {
                    if (!existing.local) await command(existing, 'GET', '/timeouts');
                    return openViewer(existing, owner);
                } catch (error) {
                    if (sessions.has(provider.name)) throw error;
                }
            }
            const config = await settings(provider.name, readConfig);
            const session = { ...config, name: provider.name, declaration: provider.browser, closing: false, started: Date.now() };
            if (!config) {
                let ended = false;
                session.local = await launchLocal(provider.browser.loginUrl, () => {
                    ended = true;
                    session.viewer?.abort();
                    if (sessions.get(provider.name) === session) sessions.delete(provider.name);
                });
                if (ended) throw failure('本机站点浏览器已退出，请重新打开', 409);
                sessions.set(provider.name, session);
                return openViewer(session, owner);
            }
            const created = await command(session, 'POST', '', { capabilities: { alwaysMatch: {
                browserName: 'chrome', pageLoadStrategy: 'none', timeouts: { pageLoad: 30000, script: 25000 },
                'goog:chromeOptions': { args: ['--start-maximized'] }
            } } });
            if (!created?.sessionId) throw failure('浏览器未返回会话编号', 502);
            session.id = created.sessionId;
            sessions.set(provider.name, session);
            try {
                await command(session, 'POST', '/url', { url: provider.browser.loginUrl });
            } catch (error) {
                await end(provider.name).catch(() => {});
                throw error;
            }
            return openViewer(session, owner);
        });
    }

    async function execute(session, args) {
        const { origin, apiOrigin = origin, fetchInPage = fetchWithCookies } = session.declaration;
        const options = { ...args, origin, apiOrigin, apiKey: session.declaration.apiKey };
        const runInPage = new Function('options', 'return (' + requestInTab.toString() + ')(options, (' + fetchInPage.toString() + '))');
        const result = session.local
            ? await session.local.evaluate(runInPage, options).catch(() => { throw failure('站点页面已关闭或正在跳转，请稍后重试', 409); })
            : await command(session, 'POST', '/execute/async', {
                script: 'return (' + runInPage + ')(arguments[0]).then(arguments[arguments.length - 1])', args: [options]
            });
        if (result?.wrongSite) {
            session.started = Date.now();
            throw failure('请在远程浏览器中返回插件声明的站点', 409);
        }
        if (!result || result.failed) throw failure('浏览器中的站点请求失败', 502);
        return result;
    }

    async function credentialsFromLogin(session, result) {
        const fields = { ...result.credentials };
        const rule = session.declaration.loginCookie;
        if (rule) {
            const params = { urls: [new URL(rule.path, session.declaration.origin).href] };
            const { cookies } = session.local
                ? await session.local.viewport('Network.getCookies', params)
                : await command(session, 'POST', '/goog/cdp/execute', { cmd: 'Network.getCookies', params });
            const selected = cookies.filter(cookie => cookie.value && (rule.name ? cookie.name === rule.name :
                cookie.httpOnly && (cookie.path.startsWith('/api/v1/auth') || /refresh/i.test(cookie.name))));
            if (selected.length) fields[rule.field] = selected.map(c => c.name + '=' + c.value).join('; ');
        }
        if (!fields.cookie && !fields.refreshCookie && !fields.accessToken) {
            throw failure('账号已验证，但没有取得插件可用的登录凭据。请在站点内重新登录后重试。', 409);
        }
        return fields;
    }

    function confirm(name, owner, save) {
        return enqueue(name, async () => {
            const session = sessions.get(name);
            if (!session) throw failure('请先打开站点浏览器', 409);
            requireOwner(session, owner);
            if (!session.declaration.saveLogin || session.owner !== owner || !session.viewer || session.viewer.signal.aborted) {
                throw failure('请先打开本站点的登录窗口', 409);
            }
            const { apiOrigin, origin, check } = session.declaration;
            const result = await execute(session, { url: new URL(check.path, apiOrigin || origin).href, method: 'GET', truthy: check.truthy, saveLogin: true });
            if (result.checkStatus) throw failure('登录状态接口未返回有效结果（HTTP ' + result.checkStatus + '），请检查远程浏览器中的站点页面', 502);
            if (result.authenticated !== true) throw failure('站点尚未确认登录，请完成站点登录后重试', 409);
            await save(await credentialsFromLogin(session, result));
            const account = result.account || '';
            try {
                await end(name);
            } catch {
                return { account, warning: '凭据已保存，但浏览器清理失败。请检查浏览器服务。' };
            }
            return { account };
        });
    }

    const timer = setInterval(() => {
        for (const [name, session] of sessions) {
            if (queues.has(name)) continue;
            if (session.closing || Date.now() - session.started > 10 * 60 * 1000) {
                enqueue(name, () => end(name)).catch(() => {});
            } else if (!session.local) {
                enqueue(name, () => command(session, 'GET', '/timeouts')).catch(() => {});
            }
        }
    }, 60000);
    timer.unref();
    return {
        start, confirm,
        insertText(name, owner, text, viewerId) {
            if (typeof text !== 'string' || !text.length || text.length > 4096) throw failure('输入文本长度无效');
            return enqueue(name, async () => {
                const session = sessions.get(name);
                if (!owner || session?.owner !== owner || !session.viewer || session.viewer.signal.aborted || viewerId !== session.viewerId) {
                    throw failure('登录画面已关闭', 409);
                }
                // Commit an entire IME result at once in the focused Chromium editor.
                if (session.local) await session.local.viewport('Input.insertText', { text });
                else await command(session, 'POST', '/goog/cdp/execute', { cmd: 'Input.insertText', params: { text } });
            });
        },
        keyboard(name, owner) {
            return enqueue(name, async () => {
                const session = sessions.get(name);
                if (!owner || session?.owner !== owner || !session.viewer || session.viewer.signal.aborted) {
                    throw failure('登录画面已关闭', 409);
                }
                if (session.local) return session.local.evaluate(keyboardRegions);
                return command(session, 'POST', '/execute/sync', { script: 'return (' + keyboardRegions + ')()', args: [] });
            });
        },
        resize(name, owner, width, height) {
            if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)) throw failure('无效的浏览器尺寸');
            return enqueue(name, async () => {
                const session = sessions.get(name);
                if (!owner || session?.owner !== owner || !session.viewer || session.viewer.signal.aborted) {
                    throw failure('登录画面已关闭', 409);
                }
                if (session.local) await session.local.resize(width, height);
                else await command(session, 'POST', '/window/rect', { x: 0, y: 0, width, height });
                // Chrome's native window has a minimum width of 500px. Fit the page
                // content to narrower phones even when the native window is wider.
                if (width < 500 || session.narrowViewport) {
                    const narrow = width < 500;
                    const cmd = narrow ? 'Emulation.setDeviceMetricsOverride' : 'Emulation.clearDeviceMetricsOverride';
                    const params = narrow ? { width, height: 0, mobile: false, deviceScaleFactor: 0 } : {};
                    if (session.local) await session.local.viewport(cmd, params);
                    else await command(session, 'POST', '/goog/cdp/execute', { cmd, params });
                    session.narrowViewport = narrow;
                }
            });
        },
        state: name => sessions.has(name) ? (sessions.get(name).closing ? 'closing' : 'pending') : 'closed',
        viewer(name, owner) {
            const session = sessions.get(name);
            if (!owner || !session?.viewer || session.viewer.signal.aborted || session.owner !== owner) return null;
            if (session.local) return { socketPath: session.local.socketPath, signal: session.viewer.signal };
            return { port: session.vncPort, signal: session.viewer.signal };
        },
        stop: (name, owner) => enqueue(name, () => {
            requireOwner(sessions.get(name), owner);
            return end(name);
        }),
        async close() {
            closed = true;
            clearInterval(timer);
            await Promise.allSettled([...new Set([...sessions.keys(), ...queues.keys()])].map(name => enqueue(name, () => end(name))));
        }
    };
}

module.exports = { defineSiteBrowser, createSiteBrowsers };
