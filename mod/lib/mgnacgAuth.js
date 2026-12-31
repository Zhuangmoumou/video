const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { raceWithAbort, throwIfAborted } = require('../../src/utils/abort');
const { parseSetCookies, mergeCookieUpdates } = require('./bainiaosheCookies');

const CONFIG_LABEL = 'mod/config/mgnacg.json';
const SITE = 'https://mgnacg.com';
const REFRESH_PATH = '/api/v1/auth/refresh';

async function readConfig(file) {
    let raw;
    try {
        raw = await fs.readFile(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw new Error('无法读取 ' + CONFIG_LABEL + '（' + error.code + '）');
    }

    let config;
    try {
        config = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
        throw new Error(CONFIG_LABEL + ' 不是有效的 JSON');
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error(CONFIG_LABEL + ' 必须是 JSON 对象');
    }

    return config;
}

function session(config) {
    function field(name) {
        const value = config[name] ?? '';
        if (typeof value !== 'string' || /[^\t\x20-\x7e\x80-\xff]/.test(value)) {
            throw new Error(CONFIG_LABEL + ' 的 ' + name + ' 必须是有效的单行请求头字符串');
        }
        return value.trim();
    }

    const token = field('accessToken').replace(/^Bearer\s+/i, '');
    const cookie = field('cookie').replace(/^Cookie:\s*/i, '');
    const userAgent = field('userAgent');
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (cookie) headers.Cookie = cookie;
    if (userAgent) headers['User-Agent'] = userAgent;
    const refreshCookie = field('refreshCookie').replace(/^Cookie:\s*/i, '');
    return { headers, refreshCookie };
}

function createMgnacgAuth(file, http, getProxyConfig) {
    let inFlight;
    let pending;

    async function persist() {
        const current = await readConfig(file);
        // 续期期间手动替换了登录信息时，优先使用新配置。
        if (current.refreshCookie !== pending.original.refreshCookie ||
            current.accessToken !== pending.original.accessToken) {
            pending = undefined;
            return session(current);
        }
        const next = { ...current, ...pending.fields };
        const temporary = file + '.' + randomUUID() + '.tmp';
        try {
            await fs.writeFile(temporary, JSON.stringify(next, null, 4) + '\n', { mode: 0o600, flag: 'wx' });
            await fs.rename(temporary, file);
        } catch {
            throw new Error('mgnacg 已取得新凭据，请检查 ' + CONFIG_LABEL + ' 的写入权限，下次请求会重试保存');
        } finally {
            await fs.unlink(temporary).catch(() => {});
        }
        pending = undefined;
        return session(next);
    }

    async function renew(previous) {
        if (pending) return persist();
        const original = await readConfig(file);
        const current = session(original);
        if (!current.refreshCookie || current.refreshCookie !== previous.refreshCookie ||
            current.headers.Authorization !== previous.headers.Authorization) return current;

        const url = SITE + REFRESH_PATH;
        const headers = { Cookie: current.refreshCookie, Origin: SITE, Referer: SITE + '/' };
        if (current.headers['User-Agent']) headers['User-Agent'] = current.headers['User-Agent'];
        let response;
        try {
            response = await http.request({ method: 'post', url, headers, maxRedirects: 0, proxy: getProxyConfig() });
        } catch {
            throw new Error('mgnacg 续期请求失败，请检查网络后重试');
        }
        if (response.status === 401 || response.status === 403) {
            throw new Error('mgnacg 续期被拒绝（HTTP ' + response.status + '），请重新登录并更新 ' + CONFIG_LABEL + ' 的 refreshCookie');
        }
        if (response.status !== 200) throw new Error('mgnacg 续期失败（HTTP ' + response.status + '）');
        const accessToken = response.data?.access_token;
        if (typeof accessToken !== 'string' || !/^[!-~]+$/.test(accessToken)) {
            throw new Error('mgnacg 续期响应缺少有效的 access_token');
        }
        const updates = parseSetCookies(response.headers?.['set-cookie'], url, Date.now()).filter(
            row => REFRESH_PATH === row.path || REFRESH_PATH.startsWith(row.path.endsWith('/') ? row.path : row.path + '/'),
        );
        const fields = { accessToken };
        if (updates.length) fields.refreshCookie = mergeCookieUpdates(current.refreshCookie, updates, 'mgnacg.com');
        pending = { original, fields };
        return persist();
    }

    function refresh(previous, signal) {
        throwIfAborted(signal);
        if (!inFlight) inFlight = renew(previous).finally(() => { inFlight = undefined; });
        return raceWithAbort(inFlight, signal);
    }

    async function load(site, signal) {
        if (site !== SITE && site !== 'https://www.mgnacg.com') return { headers: {} };
        if (inFlight) return raceWithAbort(inFlight, signal);
        if (pending) return refresh(undefined, signal);
        return session(await readConfig(file));
    }

    return { load, refresh };
}

module.exports = { createMgnacgAuth };
