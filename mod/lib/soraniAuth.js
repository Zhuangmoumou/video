const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { raceWithAbort, throwIfAborted } = require('../../src/utils/abort');

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const REFRESH_BACKOFF_MS = 30 * 1000;

function token(value) {
    return typeof value === 'string' ? value.trim().replace(/^Bearer\s+/i, '') : '';
}

function jwtExpiry(value) {
    try {
        const parts = token(value).split('.');
        if (parts.length !== 3) return null;
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        const expiry = typeof payload.exp === 'number' ? payload.exp * 1000 : NaN;
        return Number.isFinite(expiry) && expiry > 0 && expiry <= 8.64e15 ? expiry : null;
    } catch (_) {
        return null;
    }
}

function parseExpireTime(value) {
    if (typeof value === 'number') {
        const expiry = value < 1e12 ? value * 1000 : value;
        return Number.isFinite(expiry) && expiry > 0 && expiry <= 8.64e15 ? expiry : null;
    }
    if (typeof value !== 'string' || !value.trim()) return null;
    let text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) return parseExpireTime(Number(text));
    text = text.replace(/(\.\d{3})\d+/, '$1');
    // Sorani returns LocalDateTime in Asia/Shanghai, without an offset.
    if (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(text)) {
        text = text.replace(' ', 'T') + '+08:00';
    }
    const expiry = Date.parse(text);
    return Number.isFinite(expiry) ? expiry : null;
}

function getAccessExpiry(config) {
    return jwtExpiry(config.accessToken) ?? parseExpireTime(config.expireTime);
}

function authFields(config) {
    return {
        accessToken: config.accessToken,
        refreshToken: config.refreshToken,
        expireTime: config.expireTime,
    };
}

function sameCredentials(left, right) {
    return token(left.accessToken) === token(right.accessToken) &&
        token(left.refreshToken) === token(right.refreshToken);
}

function createSoraniAuth({
    configFile, configLabel, refreshUrl, http, defaultUserAgent,
    getProxyConfig, isLoginRequired, createLoginError,
    now = Date.now, fileSystem = fs, warn = (message) => console.warn('[sorani]', message),
}) {
    let refreshInFlight = null;
    let failure = null;
    let pendingSave = null;

    function refreshError(message, code = 'SORANI_REFRESH_FAILED') {
        return Object.assign(new Error(message), { code });
    }

    function headerValue(value, key) {
        if (typeof value !== 'string' || /[^\t\x20-\x7e\x80-\xff]/.test(value)) {
            throw new Error('sorani ' + key + ' 必须是有效的单行 HTTP 请求头字符串，请检查 ' + configLabel);
        }
        return value.trim();
    }

    async function readConfig() {
        let raw;
        try {
            raw = await fileSystem.readFile(configFile, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return {};
            throw new Error('无法读取 ' + configLabel + '（' + (error.code || '未知错误') + '）');
        }
        let config;
        try {
            config = JSON.parse(raw.replace(/^\uFEFF/, ''));
        } catch (_) {
            throw new Error(configLabel + ' 不是有效的 JSON');
        }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new Error(configLabel + ' 必须是 JSON 对象');
        }
        return config;
    }

    function buildHeaders(config, options) {
        const values = {};
        for (const key of ['cookie', 'accessToken', 'userAgent']) {
            values[key] = headerValue(options[key] ?? config[key] ?? '', key);
        }
        const headers = { 'User-Agent': values.userAgent || defaultUserAgent };
        const cookie = values.cookie.replace(/^Cookie:\s*/i, '');
        const accessToken = token(values.accessToken);
        if (cookie) headers.Cookie = cookie;
        if (accessToken) headers.Authorization = 'Bearer ' + accessToken;
        return headers;
    }

    function shouldRefresh(config) {
        if (!token(config.refreshToken)) return false;
        const expiry = getAccessExpiry(config);
        return !token(config.accessToken) || expiry === null || expiry <= now() + REFRESH_MARGIN_MS;
    }

    function accessStillValid(config) {
        const expiry = getAccessExpiry(config);
        return Boolean(token(config.accessToken)) && expiry !== null && expiry > now();
    }

    async function saveIssuedTokens(issued, expected) {
        let temporary;
        try {
            const current = await readConfig();
            if (!sameCredentials(current, expected)) return current;
            const merged = { ...current, ...authFields(issued) };
            temporary = path.join(path.dirname(configFile), '.' + path.basename(configFile) + '.' + randomUUID() + '.tmp');
            await fileSystem.writeFile(temporary, JSON.stringify(merged, null, 4) + '\n', { mode: 0o600, flag: 'wx' });
            await fileSystem.rename(temporary, configFile);
            return merged;
        } catch (_) {
            // Keep the issued refresh token in memory: the old one may have rotated.
            throw refreshError('sorani 登录凭据已刷新但无法保存到 ' + configLabel +
                '，请检查配置目录的写入权限；下一次操作会重试保存', 'SORANI_CONFIG_WRITE_FAILED');
        } finally {
            if (temporary) await fileSystem.unlink(temporary).catch(() => {});
        }
    }

    function handleFailure(config, force) {
        if (!failure || !sameCredentials(config, failure.config)) return false;
        if (!failure.permanent && now() >= failure.retryAt) return false;
        if (!force && !failure.permanent && accessStillValid(config)) return true;
        throw failure.error;
    }

    async function renew({ force, failedToken, userAgent }) {
        let config = await readConfig();
        if (pendingSave) {
            const pending = pendingSave;
            if (sameCredentials(config, pending.expected)) {
                config = await saveIssuedTokens(pending.issued, pending.expected);
                pendingSave = null;
                return config;
            }
            pendingSave = null;
        }
        if (force && failedToken && token(config.accessToken) !== token(failedToken)) return config;
        if (!token(config.refreshToken) || (!force && !shouldRefresh(config))) return config;
        if (handleFailure(config, force)) return config;

        const refreshToken = token(headerValue(config.refreshToken, 'refreshToken'));
        const refreshExpiry = jwtExpiry(refreshToken);
        if (refreshExpiry !== null && refreshExpiry <= now()) {
            const error = createLoginError();
            failure = { config, error, permanent: true };
            throw error;
        }
        let response;
        try {
            response = await http.post(refreshUrl, undefined, {
                headers: {
                    Authorization: 'Bearer ' + refreshToken,
                    'User-Agent': headerValue(userAgent ?? config.userAgent ?? '', 'userAgent') || defaultUserAgent,
                },
                maxRedirects: 0,
                proxy: getProxyConfig(),
            });
        } catch (_) {
            const error = refreshError('sorani 自动续期请求暂时失败，请稍后重试');
            failure = { config, error, permanent: false, retryAt: now() + REFRESH_BACKOFF_MS };
            if (!force && accessStillValid(config)) { warn(error.message); return config; }
            throw error;
        }

        const payload = response.data;
        const code = Number(payload?.code);
        if ([401, 403].includes(response.status) || [401, 403].includes(code) ||
            isLoginRequired(payload?.message || payload?.msg)) {
            const error = createLoginError();
            failure = { config, error, permanent: true };
            throw error;
        }
        const data = payload?.data;
        const success = response.status >= 200 && response.status < 300 &&
            (payload?.success === true || code === 200 || code === 0);
        let issued;
        if (success && data && typeof data === 'object' && !Array.isArray(data)) {
            try {
                const accessToken = token(headerValue(data.token ?? data.accessToken ?? '', 'accessToken'));
                const nextRefreshToken = token(headerValue(data.refreshToken ?? '', 'refreshToken'));
                const expireTime = data.expireTime ?? (
                    jwtExpiry(accessToken) === null ? null : new Date(jwtExpiry(accessToken)).toISOString()
                );
                issued = { ...config, accessToken, refreshToken: nextRefreshToken, expireTime };
                const expiry = getAccessExpiry(issued);
                const nextRefreshExpiry = jwtExpiry(nextRefreshToken);
                if (!accessToken || !nextRefreshToken || expiry === null || expiry <= now() ||
                    (nextRefreshExpiry !== null && nextRefreshExpiry <= now())) issued = null;
            } catch (_) {
                issued = null;
            }
        }
        if (!issued) {
            const error = refreshError('sorani 自动续期未取得有效的新凭据，请稍后重试');
            failure = { config, error, permanent: false, retryAt: now() + REFRESH_BACKOFF_MS };
            if (!force && accessStillValid(config)) { warn(error.message); return config; }
            throw error;
        }
        failure = null;
        pendingSave = { issued, expected: config };
        const saved = await saveIssuedTokens(issued, config);
        pendingSave = null;
        return saved;
    }

    async function ensureConfig(config, { force = false, failedToken, signal, userAgent } = {}) {
        throwIfAborted(signal);
        if (!refreshInFlight) {
            if (!pendingSave && (force && failedToken && token(config.accessToken) !== token(failedToken))) return config;
            if (!pendingSave && (!token(config.refreshToken) || (!force && !shouldRefresh(config)))) return config;
            const work = renew({ force, failedToken, userAgent });
            refreshInFlight = work.finally(() => { refreshInFlight = null; });
        }
        return raceWithAbort(refreshInFlight, signal);
    }

    async function getRequestOptions(options = {}) {
        throwIfAborted(options.signal);
        let config = await readConfig();
        // Validate overrides before a refresh can change the saved credentials.
        buildHeaders(config, options);
        const managed = options.accessToken == null;
        if (managed) config = await ensureConfig(config, options);
        const headers = buildHeaders(config, options);
        let recovery = null;
        let recoveryToken;
        const refreshAuth = managed && token(config.refreshToken) ? async (failedToken) => {
            throwIfAborted(options.signal);
            if (recovery && token(failedToken) !== recoveryToken) return false;
            if (!recovery) {
                recoveryToken = token(failedToken);
                recovery = (async () => {
                    const current = await readConfig();
                    const updated = await ensureConfig(current, {
                        force: true, failedToken, signal: options.signal, userAgent: options.userAgent,
                    });
                    throwIfAborted(options.signal);
                    const nextHeaders = buildHeaders(updated, options);
                    for (const key of ['User-Agent', 'Cookie', 'Authorization']) {
                        if (nextHeaders[key] === undefined) delete headers[key];
                        else headers[key] = nextHeaders[key];
                    }
                })();
            }
            await raceWithAbort(recovery, options.signal);
            return true;
        } : undefined;
        throwIfAborted(options.signal);
        return { signal: options.signal, headers, refreshAuth };
    }

    return { getRequestOptions };
}

module.exports = { createSoraniAuth, getAccessExpiry, parseExpireTime };
