/**
 * mgnacg.com (MIKAN · 动漫) 搜索、分集与视频直链解析插件。
 *
 * 新版站点采用 /api/v1 REST 接口，作品 ID 为 UUID：
 *   - 搜索: GET /api/v1/anime?q={keyword}&page=1&size={limit}
 *   - 分集: GET /api/v1/anime/{anime_id}
 *   - 播放: GET /api/v1/anime/{anime_id}/play/{ep_no}[?source_id={source_id}]
 *
 * 下载输入支持：
 *   - {anime_id}-{ep_no}（episodes() 返回的 input，例如 a672bb58-185b-4d42-928d-8bfdc38c5a22-29）
 *   - {anime_id}/{ep_no} 或 {anime_id}:{ep_no}
 *   - 以上格式追加 @{source_id}（可选指定线路）
 *   - https://mgnacg.com/play/{anime_id}/{ep_no}[?source_id={source_id}]
 * 未指定 source_id 时，meta 结果按线路优先级返回全部可用线路（默认线路优先）。
 */

const { createMgnacgAuth } = require('./lib/mgnacgAuth');
const path = require('node:path');
const axios = require('axios');
const { getAxiosProxyConfig } = require('../src/download/mp4');
const { throwIfAborted, isAbortError, sleep } = require('../src/utils/abort');

const SITE = 'https://mgnacg.com';
const CONFIG_LABEL = 'mod/config/mgnacg.json';
const CONFIG_FILE = path.join(__dirname, 'config', 'mgnacg.json');
const API_BASE = `${SITE}/api/v1`;
const SITE_HOSTS = new Set(['mgnacg.com', 'www.mgnacg.com']);
const DEFAULT_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const DEFAULT_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_MAX_EPISODES = 300;
const MAX_EPISODES = 500;
const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_PATTERN = new RegExp(`^${UUID_SOURCE}$`, 'i');
const EP_NO_SOURCE = '\\d+(?:\\.\\d+)?';
const EP_NO_PATTERN = new RegExp(`^${EP_NO_SOURCE}$`);
const COMPOUND_INPUT_PATTERN = new RegExp(`^(${UUID_SOURCE})[-/:](${EP_NO_SOURCE})$`, 'i');
const PLAY_PATH_PATTERN = new RegExp(`(?:^|/)play/(${UUID_SOURCE})/(${EP_NO_SOURCE})(?:/|$)`, 'i');
const ANIME_PATH_PATTERN = new RegExp(`(?:^|/)anime/(${UUID_SOURCE})(?:/|$)`, 'i');
const LEGACY_EPISODE_PATTERN = /^\d+-\d+-\d+$/;

const http = axios.create({
    timeout: 25000,
    maxRedirects: 5,
    headers: {
        'User-Agent': DEFAULT_UA,
        Accept: 'application/json,text/plain,*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    validateStatus: () => true,
});

function normalizeSite(site) {
    return String(site || SITE).trim().replace(/\/+$/, '') || SITE;
}

const auth = createMgnacgAuth(CONFIG_FILE, http, getAxiosProxyConfig);

function cleanText(value) {
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    return String(value ?? '')
        .replace(/<[^>]*>/g, '')
        .replace(/&(#x?[\da-f]+|[a-z]+);/gi, (match, entity) => {
            const key = entity.toLowerCase();
            if (key.startsWith('#x')) return String.fromCodePoint(Number.parseInt(key.slice(2), 16));
            if (key.startsWith('#')) return String.fromCodePoint(Number.parseInt(key.slice(1), 10));
            return entities[key] || match;
        })
        .replace(/\s+/g, ' ')
        .trim();
}

function summarizeTextPayload(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return '';
    if (/<(?:!doctype|html|head|body)\b/i.test(trimmed)) {
        const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const title = titleMatch ? cleanText(titleMatch[1]) : '';
        if (title) return title.slice(0, 160);
    }
    return cleanText(trimmed).slice(0, 160);
}

function extractApiErrorDetail(payload) {
    if (typeof payload === 'string') return summarizeTextPayload(payload);
    if (!payload || typeof payload !== 'object') return '';
    if (typeof payload.detail === 'string') return payload.detail.trim();
    if (typeof payload.detail?.message === 'string') return payload.detail.message.trim();
    if (Array.isArray(payload.detail)) {
        const shortQuery = payload.detail.find(
            (item) => item?.type === 'string_too_short'
                && Array.isArray(item?.loc)
                && item.loc.includes('q'),
        );
        if (shortQuery) {
            const min = Number(shortQuery?.ctx?.min_length) || 2;
            return `搜索关键词至少需要 ${min} 个字符`;
        }
        return payload.detail
            .map((item) => item?.msg || item?.message || (typeof item === 'string' ? item : ''))
            .filter(Boolean)
            .join('; ');
    }
    return String(payload.message || payload.msg || payload.error || '').trim();
}

function responseError(response) {
    const detail = extractApiErrorDetail(response.data);
    const error = new Error(
        `mgnacg API HTTP ${response.status}${detail ? `：${detail}` : ` ${response.statusText || ''}`}`.trim(),
    );
    if (response.status === 401) {
        error.message += '，请登录 mgnacg 并更新 ' + CONFIG_LABEL + ' 中的 accessToken 或 refreshCookie';
    }
    error.status = response.status;
    error.retryAfter = response.headers?.['retry-after'];
    return error;
}

function isRetryable(error) {
    return error?.status === 429 || [502, 503, 504].includes(error?.status) || !error?.status;
}

function retryDelay(error, attempt) {
    const retryAfter = Number(error?.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(30000, Math.max(500, retryAfter * 1000));
    }
    return 400 * (attempt + 1);
}

async function apiRequest(path, options = {}) {
    const site = normalizeSite(options.site);
    const { signal } = options;
    throwIfAborted(signal);
    let login = await auth.load(site, signal);
    if (login.refreshCookie && !login.headers.Authorization) {
        login = await auth.refresh(login, signal);
    } else {
        try {
            return await requestWithRetries(path, options, site, login.headers);
        } catch (error) {
            if (error.status !== 401 || !login.refreshCookie) throw error;
            login = await auth.refresh(login, signal);
        }
    }
    return requestWithRetries(path, options, site, login.headers);
}

async function requestWithRetries(path, { params, signal, retries = 2 }, baseSite, headers) {
    const url = `${baseSite}/api/v1${path.startsWith('/') ? path : `/${path}`}`;
    let lastError;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
        throwIfAborted(signal);
        try {
            const response = await http.request({
                method: 'get',
                url,
                params,
                signal,
                proxy: getAxiosProxyConfig(),
                maxRedirects: headers.Authorization || headers.Cookie ? 0 : http.defaults.maxRedirects,
                headers: { ...headers, Referer: `${baseSite}/` },
            });
            if (response.status < 200 || response.status >= 300) {
                throw responseError(response);
            }
            let data = response.data;
            if (typeof data === 'string') {
                try {
                    data = JSON.parse(data);
                } catch (_) {
                    const summary = summarizeTextPayload(data);
                    const error = new Error(
                        `mgnacg 接口未返回有效 JSON${summary ? `：${summary}` : ''}`,
                    );
                    error.status = response.status;
                    throw error;
                }
            }
            if (!data || typeof data !== 'object') {
                const error = new Error('mgnacg 接口返回格式无效');
                error.status = response.status;
                throw error;
            }
            return { response, data };
        } catch (error) {
            if (isAbortError(error, signal)) throw error;
            lastError = error;
            if (attempt >= retries || !isRetryable(error)) throw error;
            await sleep(retryDelay(error, attempt), signal);
        }
    }

    throw lastError || new Error(`mgnacg 请求失败: ${path}`);
}

function normalizeLimit(value, fallback, maximum, name = 'limit') {
    if (value == null) return fallback;
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`${name} 必须是正整数`);
    }
    return Math.min(limit, maximum);
}

function positiveNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
}

function formatEpisodeNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return String(value ?? '').trim();
    return String(number);
}

function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatAnimeStatus(anime) {
    const status = String(anime?.status || '').trim().toLowerCase();
    const current = positiveNumber(anime?.current_episodes);
    const total = positiveNumber(anime?.total_episodes);
    if (status === 'upcoming') return '即将开播';
    if (status === 'finished') return '已完结';
    if (current != null) return `更新至${formatEpisodeNumber(current)}集`;
    if (status === 'airing' || status === 'ongoing') return '连载中';
    if (total != null) return `共${formatEpisodeNumber(total)}集`;
    return '未知';
}

function resolveEpisodeCount(anime) {
    const status = String(anime?.status || '').trim().toLowerCase();
    const current = positiveNumber(anime?.current_episodes);
    const total = positiveNumber(anime?.total_episodes);
    // 新版站点对续季番剧（如第 29~38 集）会将 current_episodes 记为最大集号，而 total_episodes 才是本季总集数。
    if (status === 'finished') return total ?? current;
    return current ?? total;
}

function normalizeSearchResult(anime, site) {
    const id = String(anime?.id ?? '').trim();
    const title = cleanText(anime?.title);
    if (!UUID_PATTERN.test(id) || !title) return null;

    const currentEpisodes = positiveNumber(anime.current_episodes);
    const totalEpisodes = positiveNumber(anime.total_episodes);
    const score = anime.rating_avg == null ? null : Number(anime.rating_avg);
    const aliases = Array.isArray(anime.alt_titles)
        ? anime.alt_titles.map(cleanText).filter(Boolean)
        : [];

    return {
        id,
        title,
        url: `${site}/anime/${id}`,
        status: formatAnimeStatus(anime),
        episodeCount: resolveEpisodeCount(anime),
        currentEpisodes,
        totalEpisodes,
        releaseYear: positiveNumber(anime.release_year),
        score: Number.isFinite(score) ? score : null,
        coverUrl: cleanText(anime.cover_url),
        aliases,
    };
}

async function search(keyword, options = {}) {
    const query = String(keyword || '').trim();
    if (!query) throw new Error('搜索关键词不能为空');
    if (query.length < 2) {
        throw new Error('mgnacg 搜索关键词至少需要 2 个字符');
    }
    const site = normalizeSite(options.site);
    const limit = normalizeLimit(options.limit, DEFAULT_LIMIT, MAX_SEARCH_LIMIT, 'limit');
    const { data: payload } = await apiRequest('/anime', {
        site,
        signal: options.signal,
        params: {
            q: query,
            page: 1,
            size: limit,
        },
    });
    if (!Array.isArray(payload.items)) {
        throw new Error('mgnacg 搜索接口返回格式无效');
    }

    const results = [];
    const seen = new Set();
    for (const item of payload.items) {
        const normalized = normalizeSearchResult(item, site);
        if (!normalized || seen.has(normalized.id)) continue;
        seen.add(normalized.id);
        results.push(normalized);
        if (results.length >= limit) break;
    }
    return results;
}

function parseAnimeReference(input) {
    const series = input && typeof input === 'object' ? input : { id: input };
    const rawValue = series.id ?? series.animeId ?? series.seriesId ?? series.videoId ?? series.url;
    const raw = String(rawValue ?? '').trim();
    if (!raw) throw new Error('mgnacg 作品编号不能为空');

    let path = raw;
    if (/^https?:\/\//i.test(raw)) {
        let url;
        try {
            url = new URL(raw);
        } catch (_) {
            throw new Error(`非法 mgnacg URL: ${raw}`);
        }
        if (!SITE_HOSTS.has(url.hostname.toLowerCase())) {
            throw new Error(`mgnacg URL 域名不受支持: ${url.hostname}`);
        }
        path = url.pathname;
    }

    if (UUID_PATTERN.test(path)) {
        return { ...series, animeId: path };
    }
    const animeMatch = path.match(ANIME_PATH_PATTERN) || path.match(PLAY_PATH_PATTERN);
    if (animeMatch) {
        return { ...series, animeId: animeMatch[1] };
    }
    if (/^\d+$/.test(path) || /\/(?:media|bangumi)\/\d+/i.test(path)) {
        throw new Error(`mgnacg.com 已改版，旧版作品编号 ${raw} 已停用，请重新搜索获取新编号`);
    }
    throw new Error(`非法 mgnacg 作品编号: ${raw}`);
}

function getChinaDateString(now = new Date()) {
    const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

function filterAiredEpisodes(list, now = new Date()) {
    const today = getChinaDateString(now);
    return list.filter((episode) => {
        if (!episode?.air_date) return true;
        const airDate = String(episode.air_date).slice(0, 10);
        return !/^\d{4}-\d{2}-\d{2}$/.test(airDate) || airDate <= today;
    });
}

async function episodes(input, options = {}) {
    const series = parseAnimeReference(input);
    const animeId = series.animeId;
    const site = normalizeSite(options.site);
    const maxEpisodes = normalizeLimit(
        options.maxEpisodes,
        DEFAULT_MAX_EPISODES,
        MAX_EPISODES,
        'maxEpisodes',
    );
    const { data: detail } = await apiRequest(`/anime/${animeId}`, {
        site,
        signal: options.signal,
    });
    const rawEpisodes = Array.isArray(detail.episodes) ? detail.episodes : [];
    const airedEpisodes = filterAiredEpisodes(rawEpisodes);
    const sorted = airedEpisodes
        .filter((episode) => positiveNumber(episode?.ep_no) != null)
        .slice()
        .sort((a, b) => Number(a.ep_no) - Number(b.ep_no));

    const allEpisodes = sorted.map((episode) => {
        const epNoNumber = Number(episode.ep_no);
        const order = formatEpisodeNumber(epNoNumber);
        const rawTitle = cleanText(episode.title);
        const hasPrefix = rawTitle
            && new RegExp(`^第\\s*${escapeRegExp(order)}\\s*[集话話]`).test(rawTitle);
        const title = rawTitle
            ? (hasPrefix ? rawTitle : `第${order}集 ${rawTitle}`)
            : `第${order}集`;
        const inputCode = `${animeId}-${order}`;
        return {
            id: inputCode,
            input: inputCode,
            animeId,
            episodeId: episode.id || null,
            epNo: epNoNumber,
            order,
            title,
            airDate: episode.air_date || null,
            durationSeconds: positiveNumber(episode.duration),
            url: `${site}/play/${animeId}/${encodeURIComponent(order)}`,
        };
    });

    const sliced = allEpisodes.slice(0, maxEpisodes);
    const status = formatAnimeStatus(detail);
    return {
        id: animeId,
        animeId,
        title: cleanText(detail.title) || cleanText(series.title) || animeId,
        url: `${site}/anime/${animeId}`,
        status: status !== '未知' ? status : (cleanText(series.status) || '未知'),
        episodeCount: allEpisodes.length || resolveEpisodeCount(detail) || 0,
        episodes: sliced,
        truncated: allEpisodes.length > sliced.length,
    };
}

function parseDownloadInput(input) {
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('mgnacg 下载编号不能为空');

    let animeId = null;
    let epNoText = null;
    let sourceId = null;

    if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) {
        let url;
        try {
            url = new URL(raw, SITE);
        } catch (_) {
            throw new Error(`非法 mgnacg 播放页 URL: ${raw}`);
        }
        if (/^https?:\/\//i.test(raw) && !SITE_HOSTS.has(url.hostname.toLowerCase())) {
            throw new Error(`mgnacg URL 域名不受支持: ${url.hostname}`);
        }
        const match = url.pathname.match(PLAY_PATH_PATTERN);
        if (!match) {
            if (/\/bangumi\/\d+-\d+-\d+/i.test(url.pathname)) {
                throw new Error(`mgnacg.com 已改版，旧版播放页 ${raw} 已停用，请重新搜索获取新编号`);
            }
            throw new Error(`无法从 mgnacg 播放页提取番剧和集数编号: ${raw}`);
        }
        animeId = match[1];
        epNoText = match[2];
        const querySource = String(url.searchParams.get('source_id') || '').trim();
        if (querySource) sourceId = querySource;
    } else {
        let text = raw;
        const atIndex = text.lastIndexOf('@');
        if (atIndex > 0) {
            sourceId = text.slice(atIndex + 1).trim() || null;
            text = text.slice(0, atIndex).trim();
        }
        const playMatch = text.match(PLAY_PATH_PATTERN);
        const compoundMatch = text.match(COMPOUND_INPUT_PATTERN);
        if (playMatch) {
            animeId = playMatch[1];
            epNoText = playMatch[2];
        } else if (compoundMatch) {
            animeId = compoundMatch[1];
            epNoText = compoundMatch[2];
        } else if (LEGACY_EPISODE_PATTERN.test(text) || /^bangumi\/\d+-\d+-\d+$/i.test(text)) {
            throw new Error(`mgnacg.com 已改版，旧版编号 ${raw} 已停用，请重新搜索获取新的分集编号`);
        } else {
            throw new Error(`非法 mgnacg 下载编号: ${raw}，期望 {anime_id}-{ep_no} 或播放页 URL`);
        }
    }

    if (!UUID_PATTERN.test(animeId) || !EP_NO_PATTERN.test(epNoText)) {
        throw new Error(`非法 mgnacg 下载编号: ${raw}`);
    }
    const epNo = Number(epNoText);
    if (!Number.isFinite(epNo) || epNo <= 0) {
        throw new Error(`非法 mgnacg 集数编号: ${epNoText}`);
    }
    return { animeId, epNo, epNoText: formatEpisodeNumber(epNo), sourceId };
}

function normalizeMediaUrl(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    try {
        const url = new URL(text);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        const host = url.hostname.toLowerCase();
        // 过滤后端未配置的占位域名（如 http://change-me/...）
        if (!host || !host.includes('.') || host === 'localhost') return null;
        return url.href;
    } catch (_) {
        return null;
    }
}

const ANIME_TITLE_CACHE_TTL_MS = 10 * 60 * 1000;
const ANIME_TITLE_CACHE_MAX = 200;
const animeTitleCache = new Map();

function getCachedAnimeTitle(key) {
    const entry = animeTitleCache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
        animeTitleCache.delete(key);
        return undefined;
    }
    return entry.value;
}

function setCachedAnimeTitle(key, value) {
    if (animeTitleCache.size >= ANIME_TITLE_CACHE_MAX) {
        const oldestKey = animeTitleCache.keys().next().value;
        if (oldestKey !== undefined) animeTitleCache.delete(oldestKey);
    }
    animeTitleCache.set(key, { value, expiresAt: Date.now() + ANIME_TITLE_CACHE_TTL_MS });
}

async function resolveAnimeTitle(animeId, site, signal) {
    if (!animeId) return null;
    const cacheKey = `${site}|${animeId}`;
    const cached = getCachedAnimeTitle(cacheKey);
    if (cached !== undefined) return cached;
    try {
        const { data: detail } = await apiRequest(`/anime/${animeId}`, { site, signal, retries: 1 });
        const title = cleanText(detail?.title) || null;
        if (title) setCachedAnimeTitle(cacheKey, title);
        return title;
    } catch (error) {
        if (isAbortError(error, signal)) throw error;
        return null;
    }
}

function buildSourceEntry(source, mediaUrl, pageTitle) {
    const isHls = /\.m3u8(?:[?#]|$)/i.test(mediaUrl);
    return {
        url: mediaUrl,
        pageTitle,
        sourceId: source?.id || null,
        sourceName: source?.name || null,
        isDefault: Boolean(source?.is_default),
        hls: isHls,
    };
}

/**
 * 解析并返回下载直链（不跟随 302）。
 * 注意：新版 mgnacg.com 全站采用 no-referrer，部分线路携带 Referer 会返回 403，
 * 因此返回值中不提供 pageUrl/referer 字段，由下载器裸连直链。
 */
async function download(episodeId, options = {}) {
    const parsed = parseDownloadInput(episodeId);
    const site = normalizeSite(options.site);
    const signal = options.signal;
    throwIfAborted(signal);

    const playEndpoint = `/anime/${parsed.animeId}/play/${encodeURIComponent(parsed.epNoText)}`;
    const playPageUrl = `${site}/play/${parsed.animeId}/${encodeURIComponent(parsed.epNoText)}`;

    // 如果用户传入的是非 UUID 的线路名称，需要先查一次列表映射出对应 source_id
    const explicitSourceUuid = parsed.sourceId && UUID_PATTERN.test(parsed.sourceId) ? parsed.sourceId : null;
    const { data: initialPayload } = await apiRequest(playEndpoint, {
        site,
        signal,
        params: explicitSourceUuid ? { source_id: explicitSourceUuid } : undefined,
    });

    const episode = initialPayload.episode || null;
    const rawSources = Array.isArray(initialPayload.sources) ? initialPayload.sources.filter(Boolean) : [];
    const epTitle = cleanText(episode?.title);
    const pageTitle = epTitle ? `第${parsed.epNoText}集 ${epTitle}` : `第${parsed.epNoText}集`;
    let animeTitle = cleanText(initialPayload.anime?.title || initialPayload.anime_title || initialPayload.title) || null;
    if (options.meta && options.resolveMeta && !animeTitle) {
        animeTitle = await resolveAnimeTitle(parsed.animeId, site, signal);
    }

    if (parsed.sourceId) {
        let targetSource = rawSources.find(
            (src) => src.id === parsed.sourceId || src.name === parsed.sourceId,
        );
        let payload = initialPayload;
        if (targetSource && !normalizeMediaUrl(targetSource.url) && targetSource.id !== explicitSourceUuid) {
            const res = await apiRequest(playEndpoint, {
                site,
                signal,
                params: { source_id: targetSource.id },
            });
            payload = res.data;
            const updatedSources = Array.isArray(payload.sources) ? payload.sources : [];
            targetSource = updatedSources.find((src) => src.id === targetSource.id) || targetSource;
        }
        const mediaUrl = normalizeMediaUrl(targetSource?.url)
            || (explicitSourceUuid ? normalizeMediaUrl(payload.default_url) : null);
        if (!mediaUrl) {
            throw new Error(`mgnacg 播放接口未返回线路 ${parsed.sourceId} 的有效直链`);
        }
        const entry = buildSourceEntry(targetSource || { id: parsed.sourceId }, mediaUrl, pageTitle);
        if (!options.meta) return entry.url;
        return {
            urls: [entry],
            url: entry.url,
            pageTitle,
            animeTitle,
            episodeTitle: epTitle || null,
            episodeNumber: parsed.epNo,
            playPageUrl,
            animeId: parsed.animeId,
            epNo: parsed.epNo,
            episodeId: episode?.id || null,
            sourceId: entry.sourceId,
            sourceName: entry.sourceName,
            hls: entry.hls,
            sources: rawSources,
        };
    }

    // 未指定线路时：按默认线路优先，并发获取其余线路签名链接作为备用线路
    const orderedRaw = rawSources.slice().sort((a, b) => Number(Boolean(b.is_default)) - Number(Boolean(a.is_default)));
    const resolvedById = new Map();
    const pendingSources = [];

    for (const src of orderedRaw) {
        const directUrl = normalizeMediaUrl(src.url);
        if (directUrl) {
            resolvedById.set(src.id, directUrl);
        } else if (src.id && src.url == null) {
            pendingSources.push(src);
        }
    }

    if (pendingSources.length > 0) {
        await Promise.all(pendingSources.map(async (src) => {
            try {
                const { data } = await apiRequest(playEndpoint, {
                    site,
                    signal,
                    retries: 1,
                    params: { source_id: src.id },
                });
                const matched = Array.isArray(data.sources)
                    ? data.sources.find((item) => item?.id === src.id)
                    : null;
                const url = normalizeMediaUrl(matched?.url);
                if (url) resolvedById.set(src.id, url);
            } catch (error) {
                if (isAbortError(error, signal)) throw error;
            }
        }));
    }

    const usableSources = [];
    const seenUrls = new Set();
    for (const src of orderedRaw) {
        const mediaUrl = resolvedById.get(src.id);
        if (!mediaUrl || seenUrls.has(mediaUrl)) continue;
        seenUrls.add(mediaUrl);
        usableSources.push(buildSourceEntry(src, mediaUrl, pageTitle));
    }

    const fallbackUrl = normalizeMediaUrl(initialPayload.default_url);
    if (fallbackUrl && !seenUrls.has(fallbackUrl)) {
        seenUrls.add(fallbackUrl);
        usableSources.push(buildSourceEntry(null, fallbackUrl, pageTitle));
    }

    if (usableSources.length === 0) {
        throw new Error('mgnacg 播放接口未返回有效下载线路');
    }

    if (!options.meta) return usableSources[0].url;
    return {
        urls: usableSources,
        url: usableSources[0].url,
        pageTitle,
        animeTitle,
        episodeTitle: epTitle || null,
        episodeNumber: parsed.epNo,
        playPageUrl,
        animeId: parsed.animeId,
        epNo: parsed.epNo,
        episodeId: episode?.id || null,
        sourceId: usableSources[0].sourceId,
        sourceName: usableSources[0].sourceName,
        hls: usableSources[0].hls,
        sources: rawSources,
    };
}

module.exports = {
    credentials: {
        browser: {
            loginUrl: SITE,
            saveLogin: true,
            loginCookie: { field: 'refreshCookie', path: '/api/v1/auth/refresh' },
            check: { path: '/api/v1/auth/me', truthy: ['id'] },
            fetchInPage: async function (options) {
                const entry = document.querySelector('script[type="module"][src*="/assets/index-"]');
                if (!entry || new URL(entry.src).origin !== location.origin) throw new Error();
                const exports = await import(entry.src);
                const client = Object.values(exports).find(value => value?.defaults?.baseURL === '/api/v1' &&
                    typeof value.get === 'function');
                if (!client) throw new Error();
                try {
                    const response = await client.get(options.url);
                    const bearer = response.config?.headers?.Authorization;
                    const credentials = { accessToken: /^Bearer\s+/i.test(bearer || '')
                        ? bearer.replace(/^Bearer\s+/i, '') : null, refreshCookie: null, cookie: null, userAgent: navigator.userAgent };
                    return { status: response.status, data: response.data, credentials };
                } catch (error) {
                    if (!error.response) throw error;
                    return { status: error.response.status, data: error.response.data };
                }
            }
        },
        label: 'mgnacg',
        fields: [
            { key: 'refreshCookie', type: 'cookie', label: '续期 Cookie', help: '在网络面板的 auth/login → Cookies → Response Cookies 确认名称，再到「应用 → Cookies」找到当前值，按“名称=值”填写。' },
            { key: 'accessToken', type: 'token', label: '访问令牌', help: '可选，复制业务 API 请求头中的 Authorization。' },
            { key: 'cookie', type: 'cookie', label: '普通 API Cookie', help: '可选，复制普通 API 请求的 Cookie。' },
            { key: 'userAgent', type: 'text', label: 'User-Agent', help: '可选，使用与浏览器一致的请求头。' },
        ],
    },
    download,
    search,
    episodes,
    parseAnimeReference,
    parseDownloadInput,
    SITE,
    API_BASE,
};

// 直接运行: node mod/mgnacg.js a672bb58-185b-4d42-928d-8bfdc38c5a22-29
if (require.main === module) {
    const arg = process.argv[2] || 'a672bb58-185b-4d42-928d-8bfdc38c5a22-29';
    download(arg, { meta: true })
        .then((result) => {
            console.log(JSON.stringify(result, null, 2));
        })
        .catch((error) => {
            console.error('[mgnacg] failed:', error.message);
            process.exit(1);
        });
}
