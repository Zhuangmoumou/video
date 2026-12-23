/**
 * 白鸟社 (bainiaoshe.com) 动画搜索、分集和播放直链插件。
 *
 * 输入：JMS_ANM_2921 / 2921 / JMS_ANM_2921-1 / 2921-1。
 * 集序号从 1 开始，按站点列表顺序排列（包括 SP）；省略时取第 1 集。
 * 登录配置：mod/config/bainiaoshe.json。
 * 调试：node mod/bainiaoshe.js JMS_ANM_2921-1
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { validateHeaderValue } = require('node:http');
const axios = require('axios');
const { getAxiosProxyConfig } = require('../src/download/mp4');
const { throwIfAborted, isAbortError, sleep } = require('../src/utils/abort');

const SITE = 'https://bainiaoshe.com';
const SITE_HOSTS = new Set(['bainiaoshe.com', 'www.bainiaoshe.com']);
const CONFIG_LABEL = 'mod/config/bainiaoshe.json';
const CONFIG_FILE = path.join(__dirname, 'config', 'bainiaoshe.json');
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const http = axios.create({ timeout: 20000, maxRedirects: 0, validateStatus: () => true });

function headerValue(value, field) {
    if (typeof value !== 'string') throw new Error(`${CONFIG_LABEL} 的 ${field} 必须是字符串`);
    try {
        validateHeaderValue(field, value);
    } catch (_) {
        throw new Error(`${CONFIG_LABEL} 的 ${field} 不是有效的单行 HTTP 请求头`);
    }
    return value.trim();
}

function cookieHeader(value, pathname = null) {
    if (!Array.isArray(value)) return headerValue(value, 'cookie').replace(/^Cookie:\s*/i, '');
    const cookies = [];
    let available = 0;
    for (const cookie of value) {
        if (!cookie || typeof cookie !== 'object' ||
            typeof cookie.name !== 'string' || !cookie.name || /[\s=;,]/.test(cookie.name) ||
            typeof cookie.value !== 'string' || /[;\r\n]/.test(cookie.value)) {
            throw new Error(`${CONFIG_LABEL} 的 cookie 数组必须包含有效的 name/value`);
        }
        const domain = String(cookie.domain || 'bainiaoshe.com').toLowerCase().replace(/^\./, '');
        if (domain !== 'bainiaoshe.com') continue;
        if (cookie.expirationDate != null && !cookie.session && Number(cookie.expirationDate) <= Date.now() / 1000) continue;
        available += 1;
        const cookiePath = String(cookie.path || '/');
        if (pathname && pathname !== cookiePath && !pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`)) continue;
        cookies.push(`${cookie.name}=${cookie.value}`);
    }
    if (value.length && !available) {
        throw new Error(`${CONFIG_LABEL} 中没有适用于 bainiaoshe.com 的有效 Cookie，请从该域名重新导出`);
    }
    return headerValue(cookies.join('; '), 'cookie');
}

async function requestContext(options) {
    throwIfAborted(options.signal);
    let raw;
    try {
        raw = await fs.readFile(CONFIG_FILE, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw new Error(`无法读取 ${CONFIG_LABEL}（${error.code || '未知错误'}）`);
    }
    let config = {};
    if (raw !== undefined) {
        try {
            config = JSON.parse(raw.replace(/^\uFEFF/, ''));
        } catch (_) {
            throw new Error(`${CONFIG_LABEL} 不是有效的 JSON`);
        }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new Error(`${CONFIG_LABEL} 必须是 JSON 对象`);
        }
    }
    const token = headerValue(options.accessToken ?? config.accessToken ?? '', 'accessToken').replace(/^Bearer\s+/i, '');
    const cookie = options.cookie ?? config.cookie ?? '';
    cookieHeader(cookie);
    const headers = {
        'User-Agent': headerValue(options.userAgent ?? config.userAgent ?? '', 'userAgent') || DEFAULT_UA,
        Accept: 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Origin: SITE,
        Referer: `${SITE}/`,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    throwIfAborted(options.signal);
    return { headers, cookie, signal: options.signal };
}

function responseError(response) {
    const payload = response.data;
    const code = String(payload?.error || payload?.code || '');
    const message = String(payload?.message || payload?.msg || '').trim();
    let text;
    if (response.status === 401 || /^(?:LOGIN_REQUIRED|UNAUTHORIZED|TOKEN_EXPIRED|INVALID_TOKEN)$/i.test(code) || /请先登录|登录.{0,8}(?:失效|过期)/.test(message)) {
        text = `白鸟社需要登录或登录已失效，请在 ${CONFIG_LABEL} 中填写或更新 accessToken 或 cookie`;
    } else if (code === 'DAILY_QUOTA_EXCEEDED') {
        text = '白鸟社今日观看额度已用完，请到站点查看额度或等待恢复';
    } else if (response.status === 429 || /^(?:ACCOUNT_LIMIT|RATE_LIMITED|TOO_MANY_REQUESTS)$/.test(code)) {
        const wait = Number(payload?.waitSeconds);
        text = `白鸟社请求受限${Number.isFinite(wait) && wait > 0 ? `，请 ${Math.ceil(wait)} 秒后重试` : '，请稍后重试'}`;
    } else {
        text = `白鸟社接口失败：${message || code || `HTTP ${response.status}`}`;
    }
    const error = new Error(text);
    error.code = code || `HTTP_${response.status}`;
    error.status = response.status;
    return error;
}

async function apiRequest(endpoint, context, { method = 'GET', data } = {}) {
    // 播放 POST 可能消耗观看额度，不自动重试。
    const attempts = method === 'GET' ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        throwIfAborted(context.signal);
        try {
            const headers = { ...context.headers };
            const cookie = cookieHeader(context.cookie, new URL(endpoint, SITE).pathname);
            if (cookie) headers.Cookie = cookie;
            const response = await http.request({
                method,
                url: `${SITE}${endpoint}`,
                data,
                headers,
                signal: context.signal,
                proxy: getAxiosProxyConfig(),
            });
            const payload = response.data;
            if (response.status < 200 || response.status >= 300) throw responseError(response);
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                const error = new Error('白鸟社接口没有返回 JSON，请检查站点是否要求浏览器验证');
                error.status = response.status;
                throw error;
            }
            if (payload.success === false || (payload.code != null && ![0, 200, '0', '200'].includes(payload.code))) {
                throw responseError(response);
            }
            return payload;
        } catch (error) {
            if (context.signal?.aborted || isAbortError(error)) throw error;
            const retryable = !error.status || [502, 503, 504].includes(error.status);
            if (attempt + 1 >= attempts || !retryable) {
                if (error.status) throw error;
                throw new Error(`白鸟社接口请求失败（${error.code || '网络错误'}）`);
            }
            await sleep(400 * (attempt + 1), context.signal);
        }
    }
}

function normalizeInput(input) {
    let raw = String(input ?? '').trim();
    let episodeOrder = null;
    if (/^https?:\/\//i.test(raw)) {
        let url;
        try { url = new URL(raw); } catch (_) { throw new Error('非法白鸟社 URL'); }
        if (!SITE_HOSTS.has(url.hostname.toLowerCase()) || url.username || url.password) {
            throw new Error('白鸟社 URL 必须来自 bainiaoshe.com');
        }
        const hashQuery = url.hash.includes('?') ? url.hash.slice(url.hash.indexOf('?') + 1) : '';
        const params = new URLSearchParams(hashQuery);
        raw = params.get('workId') || params.get('id') || url.searchParams.get('workId') || url.searchParams.get('id') || '';
        const ep = params.get('ep') ?? url.searchParams.get('ep');
        if (ep != null) {
            if (!/^\d+$/.test(ep)) throw new Error('白鸟社集序号必须是从 1 开始的整数');
            episodeOrder = Number(ep);
        }
    }
    const match = raw.match(/^(?:JMS_ANM_)?(\d+)(?:-(\d+))?$/i);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) < 1) {
        throw new Error('非法白鸟社动画编号，期望 JMS_ANM_2921 或 JMS_ANM_2921-1');
    }
    if (match[2] != null) episodeOrder = Number(match[2]);
    if (episodeOrder != null && (!Number.isSafeInteger(episodeOrder) || episodeOrder < 1)) {
        throw new Error('白鸟社集序号必须是从 1 开始的整数');
    }
    return { id: `JMS_ANM_${Number(match[1])}`, episodeOrder };
}

function positiveLimit(value, fallback, maximum, label) {
    if (value == null) return fallback;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
        throw new Error(`${label} 必须是 1 到 ${maximum} 之间的整数`);
    }
    return number;
}

function isAnime(item) {
    return /^JMS_ANM_\d+$/.test(String(item?.id || '')) && (!item.mediaType || item.mediaType === 'anime');
}

function buildPageUrl(id, title, episodeOrder = null) {
    // 站点的详情和播放器是弹层；使用真实搜索页，并附上插件可识别的编号。
    const query = new URLSearchParams({ q: title || id, type: 'anime', workId: id });
    if (episodeOrder != null) query.set('ep', String(episodeOrder));
    return `${SITE}/#/search?${query}`;
}

function workSummary(item) {
    const title = String(item.title || item.id).trim();
    return {
        id: item.id,
        title,
        url: buildPageUrl(item.id, title),
        status: String(item.status || '未知').trim(),
        episodeCount: Number.isSafeInteger(Number(item.totalEpisodes)) && Number(item.totalEpisodes) >= 0
            ? Number(item.totalEpisodes) : null,
    };
}

async function loadDetail(id, context) {
    const query = new URLSearchParams({ action: 'detail', id, channel: 'anime' });
    const payload = await apiRequest(`/api/media-catalog?${query}`, context);
    const detail = payload.data;
    if (!isAnime(detail) || detail.id !== id || !Array.isArray(detail.episodes)) {
        throw new Error('白鸟社动画详情或分集列表无效');
    }
    return detail;
}

async function search(keyword, options = {}) {
    const query = String(keyword || '').trim();
    if (!query || query.length > 100) throw new Error('搜索关键词必须是 1 到 100 个字符');
    const limit = positiveLimit(options.limit, 20, 50, 'limit');
    const context = await requestContext(options);
    const params = new URLSearchParams({ action: 'search', channel: 'anime', limit: String(limit), q: query });
    const payload = await apiRequest(`/api/media-catalog?${params}`, context);
    if (!Array.isArray(payload.list)) throw new Error('白鸟社搜索结果格式无效');
    const seen = new Set();
    return payload.list.filter((item) => {
        if (!isAnime(item) || seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
    }).slice(0, limit).map(workSummary);
}

async function episodes(input, options = {}) {
    const raw = input && typeof input === 'object' ? input.id ?? input.url : input;
    const { id } = normalizeInput(raw);
    const maxEpisodes = positiveLimit(options.maxEpisodes, 300, 500, 'maxEpisodes');
    const context = await requestContext(options);
    const detail = await loadDetail(id, context);
    const summary = workSummary(detail);
    const list = detail.episodes.map((episode, index) => {
        if (!episode || typeof episode !== 'object') return null;
        const order = index + 1;
        const input = `${id}-${order}`;
        return {
            id: input,
            input,
            order,
            episodeIndex: index,
            title: String(episode.name || `第${order}集`).trim(),
            url: buildPageUrl(id, summary.title, order),
        };
    }).filter(Boolean);
    const count = Math.max(summary.episodeCount || 0, list.length);
    const selected = list.slice(0, maxEpisodes);
    return { ...summary, episodeCount: count, episodes: selected, truncated: selected.length < count };
}

function mediaSources(episode) {
    const values = [episode?.video, ...(Array.isArray(episode?.backups) ? episode.backups : [])];
    const sources = [];
    for (const value of values) {
        if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) continue;
        if (!/^https?:\/\//i.test(value.trim()) && !/^\/(?![\/\\])/.test(value.trim())) continue;
        try {
            const url = new URL(value.trim(), `${SITE}/`);
            if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
                ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || sources.includes(url.href)) continue;
            sources.push(url.href);
        } catch (_) {}
    }
    const isMp4 = (url) => /\.mp4(?:[?#]|$)/i.test(url);
    return [...sources.filter(isMp4), ...sources.filter((url) => !isMp4(url))];
}

async function download(input, options = {}) {
    const { id, episodeOrder } = normalizeInput(input);
    const context = await requestContext(options);
    const detail = await loadDetail(id, context);
    const index = (episodeOrder ?? 1) - 1;
    const episode = detail.episodes[index];
    if (!episode || typeof episode !== 'object') {
        throw new Error(`白鸟社集序号 ${index + 1} 不存在（共 ${detail.episodes.length} 集）`);
    }
    const episodeTitle = String(episode.name || `第${index + 1}集`).trim();
    const payload = await apiRequest('/api/media-source', context, {
        method: 'POST',
        data: { action: 'online', kind: 'anime', count: 1, workId: id, workTitle: detail.title, epName: episodeTitle, epIndex: index },
    });
    const urls = mediaSources(payload.episode);
    if (!urls.length) throw new Error('白鸟社未返回可下载的播放地址');
    if (!options.meta) return urls[0];
    return {
        url: urls[0],
        urls,
        pageUrl: `${SITE}/`,
        pageTitle: `${detail.title || id} ${episodeTitle}`,
        animeTitle: detail.title || null,
        videoId: id,
        episodeOrder: index + 1,
        episodeIndex: index,
        episodeTitle,
    };
}

module.exports = { download, search, episodes, normalizeInput, buildPageUrl, SITE };

if (require.main === module) {
    const input = process.argv[2];
    if (!input) {
        console.error('用法：node mod/bainiaoshe.js JMS_ANM_2921-1');
        process.exitCode = 1;
    } else {
        download(input, { meta: true })
            .then((result) => console.log(JSON.stringify(result, null, 2)))
            .catch((error) => { console.error('[bainiaoshe] failed:', error.message); process.exitCode = 1; });
    }
}
