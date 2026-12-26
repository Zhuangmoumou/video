const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { validateHeaderValue } = require('node:http');
const { raceWithAbort, throwIfAborted } = require('../../src/utils/abort');

const SESSION_COOKIE = 'jms_session_v1';
const AUTH_PATH = '/api/auth';
const CHECK_BACKOFF_MS = 30000;
const MAX_BACKOFFS = 64;
const domainOf = (cookie, host) => String(cookie.domain || host).toLowerCase().replace(/^\./, '');
const pathMatches = (pathname, cookiePath) => pathname === cookiePath ||
    pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : cookiePath + '/');

function cookieRows(value, host) {
    if (Array.isArray(value)) return value.map((cookie) => ({ ...cookie }));
    return String(value || '').replace(/^Cookie:\s*/i, '').split(';').flatMap((part) => {
        const index = part.indexOf('=');
        return index > 0 ? [{
            name: part.slice(0, index).trim(), value: part.slice(index + 1).trim(), domain: host, path: '/',
        }] : [];
    });
}

function sessionSignature(cookie, host) {
    return JSON.stringify(cookieRows(cookie, host).filter((row) =>
        row.name === SESSION_COOKIE && domainOf(row, host) === host,
    ).map((row) => [domainOf(row, host), row.path || '/', row.value]).sort());
}

function parseSetCookies(lines, requestUrl, now) {
    const url = new URL(requestUrl);
    const host = url.hostname.toLowerCase();
    const defaultPath = url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/';
    const cookies = [];
    for (const line of Array.isArray(lines) ? lines : typeof lines === 'string' ? [lines] : []) {
        if (typeof line !== 'string' || /[\r\n\0]/.test(line)) continue;
        const [pair, ...parts] = line.split(';');
        const index = pair.indexOf('=');
        const name = pair.slice(0, index).trim();
        const value = pair.slice(index + 1).trim();
        if (index < 1 || !/^[!#$%&'*+\-.^_`|~\da-z]+$/i.test(name)) continue;
        try { validateHeaderValue('Cookie', name + '=' + value); }
        catch (_) { continue; }
        const attributes = new Map(parts.map((part) => {
            const index = part.indexOf('=');
            return index < 0 ? [part.trim().toLowerCase(), true] :
                [part.slice(0, index).trim().toLowerCase(), part.slice(index + 1).trim()];
        }));
        const domain = String(attributes.get('domain') || host).toLowerCase().replace(/^\./, '');
        if (domain !== host) continue;
        const cookiePath = attributes.get('path');
        const row = {
            name, value, domain, path: typeof cookiePath === 'string' && cookiePath.startsWith('/') ? cookiePath : defaultPath,
            hostOnly: !attributes.has('domain'), secure: attributes.has('secure'), httpOnly: attributes.has('httponly'),
            session: true,
        };
        let expiry;
        const maxAge = attributes.get('max-age');
        if (typeof maxAge === 'string' && /^-?\d+$/.test(maxAge) && Number.isFinite(Number(maxAge))) {
            expiry = now + Number(maxAge) * 1000;
            if (Number(maxAge) <= 0) row.deleted = true;
        } else if (typeof attributes.get('expires') === 'string') {
            expiry = Date.parse(attributes.get('expires'));
        }
        if (Number.isFinite(expiry) && Math.abs(expiry) <= 8.64e15) {
            row.expirationDate = expiry / 1000;
            row.session = false;
            if (expiry <= now) row.deleted = true;
        }
        const sameSite = String(attributes.get('samesite') || '').toLowerCase();
        if (['lax', 'strict', 'none'].includes(sameSite)) row.sameSite = sameSite === 'none' ? 'no_restriction' : sameSite;
        cookies.push(row);
    }
    return cookies;
}

function mergeCookieUpdates(cookie, updates, host) {
    const array = Array.isArray(cookie);
    let rows = cookieRows(cookie, host);
    for (const update of updates) {
        const matches = (row) => row.name === update.name && (!array ||
            (domainOf(row, host) === update.domain && String(row.path || '/') === update.path));
        const previous = rows.find(matches);
        rows = rows.filter((row) => !matches(row));
        if (update.deleted) continue;
        const next = { ...previous, ...update };
        delete next.deleted;
        if (next.session) delete next.expirationDate;
        rows.push(next);
    }
    return array ? rows : rows.map((row) => row.name + '=' + row.value).join('; ');
}

function compactUpdates(updates) {
    const result = new Map();
    for (const row of updates) result.set(JSON.stringify([row.name, row.domain, row.path]), row);
    return [...result.values()];
}

function createBainiaosheCookies({
    configFile, configLabel, site, http, cookieHeader, headerValue, defaultUserAgent, getProxyConfig,
    now = Date.now, fileSystem = fs, warn = (message) => console.warn('[bainiaoshe]', message),
}) {
    const host = new URL(site).hostname;
    const checks = new Map();
    const backoffs = new Map();
    let currentFamily = null;
    let writes = Promise.resolve();

    function enqueue(work) {
        const result = writes.then(work);
        writes = result.catch(() => {});
        return result;
    }

    function checkKey(family, headers) {
        const credentials = family.managed ? sessionSignature(family.cookie, host) : family.cookie;
        return (family.managed ? family.id : 'override') + ':' + createHash('sha256')
            .update(JSON.stringify([credentials, headers.Authorization, headers['User-Agent']])).digest('hex');
    }

    function deferCheck(key, family, headers) {
        for (const [entry, until] of backoffs) if (until <= now()) backoffs.delete(entry);
        // 响应仍可能更新 Cookie；新旧凭据都需要退避。
        for (const deferredKey of new Set([key, checkKey(family, headers)])) {
            backoffs.delete(deferredKey);
            if (backoffs.size >= MAX_BACKOFFS) backoffs.delete(backoffs.keys().next().value);
            backoffs.set(deferredKey, now() + CHECK_BACKOFF_MS);
        }
    }

    function authSignature(cookie, accessToken) {
        return sessionSignature(cookie, host) + ':' + String(accessToken || '').trim().replace(/^Bearer\s+/i, '');
    }

    function writeError() {
        return Object.assign(new Error('白鸟社 Cookie 已更新但无法保存到 ' + configLabel +
            '，请检查配置目录写入权限；下一次调用会先重试保存'), {
            code: 'BAINIAOSHE_COOKIE_WRITE_FAILED', status: 500,
        });
    }

    function loginError() {
        return Object.assign(new Error('白鸟社登录已失效，请重新登录并更新 ' + configLabel + ' 中的 cookie'), {
            code: 'LOGIN_REQUIRED', status: 401,
        });
    }

    async function readConfig() {
        let raw;
        try { raw = await fileSystem.readFile(configFile, 'utf8'); }
        catch (error) {
            if (error.code === 'ENOENT') return {};
            throw new Error('无法读取 ' + configLabel + '（' + (error.code || '未知错误') + '）');
        }
        let config;
        try { config = JSON.parse(raw.replace(/^\uFEFF/, '')); }
        catch (_) { throw new Error(configLabel + ' 不是有效的 JSON'); }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new Error(configLabel + ' 必须是 JSON 对象');
        }
        return config;
    }

    function newFamily(cookie, config, managed) {
        return {
            id: randomUUID(), cookie: Array.isArray(cookie) ? cookie.map((row) => ({ ...row })) : cookie,
            expiresAt: config.cookieExpiresAt || '', managed, detached: false, pending: [],
            fileSignature: authSignature(config.cookie, config.accessToken),
        };
    }

    async function saveFamily(family, config) {
        if (!family.pending.length || !family.managed || family.detached) return;
        const mergedCookie = mergeCookieUpdates(config.cookie ?? '', family.pending, host);
        const merged = { ...config, cookie: mergedCookie };
        if (family.pending.some((row) => row.name === SESSION_COOKIE && pathMatches(AUTH_PATH, row.path))) {
            merged.cookieExpiresAt = family.expiresAt;
        }
        const temporary = path.join(path.dirname(configFile), '.' + path.basename(configFile) + '.' + randomUUID() + '.tmp');
        try {
            await fileSystem.writeFile(temporary, JSON.stringify(merged, null, 4) + '\n', { mode: 0o600, flag: 'wx' });
            await fileSystem.rename(temporary, configFile);
        } catch (_) {
            throw writeError();
        } finally {
            await fileSystem.unlink(temporary).catch(() => {});
        }
        family.cookie = mergedCookie;
        family.fileSignature = authSignature(mergedCookie, merged.accessToken);
        family.pending = [];
        family.warnedWrite = false;
    }

    async function acceptCookies(family, lines, requestUrl, signature, strict = false) {
        if (new URL(requestUrl).origin !== new URL(site).origin) return;
        const parsed = parseSetCookies(lines, requestUrl, now());
        if (!parsed.length) return;
        return enqueue(async () => {
            let config;
            if (family.managed && !family.detached) {
                try {
                    config = await readConfig();
                    if (authSignature(config.cookie, config.accessToken) !== family.fileSignature) {
                        family.detached = true;
                        if (currentFamily === family) currentFamily = null;
                    } else {
                        family.cookie = mergeCookieUpdates(config.cookie ?? '', family.pending, host);
                    }
                } catch (_) { /* 保留内存中的新 Cookie，后续操作再尝试保存。 */ }
            }
            const stale = signature !== sessionSignature(family.cookie, host);
            const updates = stale ? parsed.filter((row) => row.name !== SESSION_COOKIE) : parsed;
            if (!updates.length) return;
            family.cookie = mergeCookieUpdates(family.cookie, updates, host);
            const session = updates.filter((row) => row.name === SESSION_COOKIE && pathMatches(AUTH_PATH, row.path)).at(-1);
            if (session) family.expiresAt = !session.deleted && Number.isFinite(session.expirationDate) ?
                new Date(session.expirationDate * 1000).toISOString() : '';
            if (!family.managed || family.detached) return;
            family.pending = compactUpdates([...family.pending, ...updates]);
            try {
                if (!config) throw writeError();
                await saveFamily(family, config);
            }
            catch (_) {
                if (strict) throw writeError();
                if (!family.warnedWrite) { family.warnedWrite = true; warn(writeError().message); }
            }
        });
    }

    async function checkSession(family, headers) {
        const cookie = cookieHeader(family.cookie, AUTH_PATH);
        if (!cookieRows(cookie, host).some((row) => row.name === SESSION_COOKIE && row.value)) return family;
        const key = checkKey(family, headers);
        if (backoffs.get(key) > now()) return family;
        if (!checks.has(key)) {
            const work = Promise.resolve().then(async () => {
                const requestCookie = cookieHeader(family.cookie, AUTH_PATH);
                const signature = sessionSignature(family.cookie, host);
                let response;
                try {
                    response = await http.request({
                        method: 'GET', url: site + AUTH_PATH + '?action=me&platform=desktop',
                        headers: { ...headers, Cookie: requestCookie }, proxy: getProxyConfig(),
                    });
                } catch (_) {
                    deferCheck(key, family, headers);
                    warn('白鸟社会话检查暂时失败，保留现有 Cookie 继续尝试当前操作');
                    return family;
                }
                const payload = response.data;
                const code = String(payload?.error || payload?.code || '');
                const unauthorized = response.status === 401 ||
                    /^(?:LOGIN_REQUIRED|UNAUTHORIZED|TOKEN_EXPIRED|INVALID_TOKEN)$/i.test(code) ||
                    /请先登录|登录.{0,8}(?:失效|过期)/.test(String(payload?.message || ''));
                const success = response.status >= 200 && response.status < 300 && payload?.success === true && !!payload?.user;
                await acceptCookies(family, response.headers?.['set-cookie'], site + AUTH_PATH, signature, success);
                if (unauthorized) throw loginError();
                if ([429, 502, 503, 504].includes(response.status)) {
                    deferCheck(key, family, headers);
                    warn('白鸟社会话检查暂时失败，保留现有 Cookie 继续尝试当前操作');
                    return family;
                }
                if (!success) {
                    throw Object.assign(new Error('白鸟社会话检查未返回有效登录信息（HTTP ' + response.status + '）'), {
                        code: 'BAINIAOSHE_SESSION_CHECK_FAILED', status: response.status,
                    });
                }
                if (!headers.Authorization && !cookieRows(cookieHeader(family.cookie, AUTH_PATH), host).some(
                    (row) => row.name === SESSION_COOKIE && row.value,
                )) throw loginError();
                backoffs.delete(key);
                return family;
            }).finally(() => { checks.delete(key); });
            checks.set(key, work);
            work.catch(() => {});
        }
        return checks.get(key);
    }

    async function requestContext(options = {}) {
        throwIfAborted(options.signal);
        const prepared = await enqueue(async () => {
            throwIfAborted(options.signal);
            const config = await readConfig();
            const token = headerValue(options.accessToken ?? config.accessToken ?? '', 'accessToken').replace(/^Bearer\s+/i, '');
            const cookie = options.cookie ?? config.cookie ?? '';
            const headers = {
                'User-Agent': headerValue(options.userAgent ?? config.userAgent ?? '', 'userAgent') || defaultUserAgent,
                Accept: 'application/json', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                Origin: site, Referer: site + '/',
            };
            if (token) headers.Authorization = 'Bearer ' + token;
            const managed = options.cookie == null && options.accessToken == null;
            let family;
            if (managed) {
                const signature = authSignature(config.cookie, config.accessToken);
                if (!currentFamily || currentFamily.fileSignature !== signature) {
                    if (currentFamily) currentFamily.detached = true;
                    currentFamily = newFamily(cookie, config, true);
                }
                family = currentFamily;
                if (family.pending.length) await saveFamily(family, config);
                else {
                    family.cookie = Array.isArray(cookie) ? cookie.map((row) => ({ ...row })) : cookie;
                    family.expiresAt = config.cookieExpiresAt || '';
                }
            } else family = newFamily(cookie, config, false);
            cookieHeader(family.cookie);
            return { family, headers };
        });
        throwIfAborted(options.signal);
        const family = await raceWithAbort(checkSession(prepared.family, prepared.headers), options.signal);
        throwIfAborted(options.signal);
        return {
            headers: prepared.headers, signal: options.signal,
            cookieFor(pathname) {
                return { header: cookieHeader(family.cookie, pathname), signature: sessionSignature(family.cookie, host) };
            },
            acceptCookies(lines, requestUrl, signature) {
                return acceptCookies(family, lines, requestUrl, signature);
            },
        };
    }

    return { requestContext };
}

module.exports = { createBainiaosheCookies, parseSetCookies, mergeCookieUpdates };
