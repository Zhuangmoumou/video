/**
 * 稀饭动漫 Next (next.xifanacg.com) 搜索、分集和直链插件。
 *
 * 下载输入支持：
 *   - episode_id
 *   - anime_id-episode_id（episodes() 返回的 input）
 *   - episode_id@source_id（可选指定线路）
 *   - https://next.xifanacg.com/anime/{anime_id}/play/{episode_id}
 * 未指定 source_id 时，meta 结果按接口顺序返回全部可用线路。
 */

const axios = require('axios');
const path = require('node:path');
const { createTokenAuth } = require('./lib/tokenAuth');
const { getAxiosProxyConfig } = require('../src/download/mp4');

const SITE = 'https://next.xifanacg.com';
const API_BASE = 'https://api.xifanacg.com';
const API_KEY = 'sb_publishable_OBIVAWACIX6lPXrO98_z24_HcsmalkA';
const SITE_HOSTS = new Set(['next.xifanacg.com', 'xifanacg.com', 'www.xifanacg.com']);
const DEFAULT_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const DEFAULT_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_MAX_EPISODES = 300;
const MAX_EPISODES = 500;
const PLAYBACK_INTERVAL_MS = 1200;

const http = axios.create({
    timeout: 25000,
    maxRedirects: 5,
    headers: {
        'User-Agent': DEFAULT_UA,
        Accept: 'application/json,text/plain,*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Origin: SITE,
        Referer: `${SITE}/`,
        apikey: API_KEY,
        Authorization: `Bearer ${API_KEY}`,
    },
    validateStatus: () => true,
});

const CONFIG_LABEL = 'mod/config/xifan.json';
const { getRequestOptions } = createTokenAuth({
    provider: 'xifan',
    configFile: path.join(__dirname, 'config', 'xifan.json'),
    configLabel: CONFIG_LABEL,
    defaultUserAgent: DEFAULT_UA,
    requestRefresh(refreshToken, userAgent) {
        return http.post(API_BASE + '/auth/v1/token?grant_type=refresh_token', { refresh_token: refreshToken }, {
            headers: { 'User-Agent': userAgent },
            maxRedirects: 0,
            proxy: getAxiosProxyConfig(),
        });
    },
    decodeRefresh(payload) {
        if (!payload?.access_token || !payload?.refresh_token) return null;
        return {
            accessToken: payload.access_token,
            refreshToken: payload.refresh_token,
            expireTime: payload.expires_at ?? (payload.expires_in > 0
                ? Math.floor(Date.now() / 1000) + Number(payload.expires_in) : null),
        };
    },
    refreshRejected(response) {
        if (response.status === 401) return true;
        return response.status === 400 && (
            ['refresh_token_not_found', 'refresh_token_already_used', 'session_not_found'].includes(response.data?.error_code) ||
            /invalid refresh token/i.test(response.data?.msg || response.data?.message || '')
        );
    },
    createLoginError() {
        return new Error('稀饭刷新令牌已失效，请重新登录并更新 ' + CONFIG_LABEL);
    },
});

let playbackQueue = Promise.resolve();
let lastPlaybackStartedAt = 0;

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const error = new Error('任务被中止');
        error.name = 'AbortError';
        throw error;
    }
}

function sleep(ms, signal) {
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            const error = new Error('任务被中止');
            error.name = 'AbortError';
            reject(error);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function playbackError(payload) {
    const code = String(payload?.error || payload?.code || '').trim();
    const messages = {
        rate_limited: '请求过于频繁',
        unauthenticated: '播放接口鉴权失败',
        forbidden: '该番剧需要登录后才能播放',
        not_found: '找不到该集或该集尚未发布',
        hls_not_ready: '该集的 HLS 线路尚未就绪',
        hls_not_supported: '该集暂不支持 HLS 线路',
        playback_service_unavailable: '播放服务暂时不可用',
    };
    const detail = payload?.message || payload?.detail || payload?.msg;
    const error = new Error(
        `稀饭直链解析失败：${messages[code] || detail || code || '接口返回失败'}`,
    );
    error.apiCode = code;
    error.retryAfter = payload?.retry_after;
    error.status = code === 'rate_limited'
        ? 429
        : code === 'playback_service_unavailable'
            ? 503
            : 400;
    return error;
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

function responseError(response) {
    const payload = response.data;
    const code = String(payload?.code || payload?.error || '').trim();
    const detail = typeof payload === 'string'
        ? summarizeTextPayload(payload)
        : payload?.message || payload?.details || payload?.hint || payload?.msg;
    const text = [code, detail].filter(Boolean).join(': ');
    const error = new Error(
        `稀饭 API HTTP ${response.status}${text ? `：${text}` : ` ${response.statusText || ''}`}`.trim(),
    );
    error.status = response.status;
    error.retryAfter = response.headers?.['retry-after'] || payload?.retry_after;
    error.apiCode = code;
    return error;
}

function isAborted(error, signal) {
    return signal?.aborted || error?.name === 'AbortError' || error?.name === 'CanceledError' ||
        error?.code === 'ERR_CANCELED';
}

function isRetryable(error) {
    return error?.apiCode === 'rate_limited' || error?.status === 429 ||
        [502, 503, 504].includes(error?.status) || !error?.status;
}

function retryDelay(error, attempt) {
    const retryAfter = Number(error?.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(30000, Math.max(500, retryAfter * 1000));
    }
    if (error?.status === 429 || error?.apiCode === 'rate_limited') {
        return Math.min(30000, PLAYBACK_INTERVAL_MS * (attempt + 1));
    }
    return 400 * (attempt + 1);
}

async function apiRequest(path, options = {}) {
    const { headers, refreshAuth } = await getRequestOptions({ signal: options.signal });
    try {
        return await requestWithRetries(path, options, headers);
    } catch (error) {
        if (error.status !== 401 && error.apiCode !== 'unauthenticated') throw error;
        if (!refreshAuth || !await refreshAuth(headers.Authorization)) {
            error.message += '，请检查 ' + CONFIG_LABEL + ' 中的登录数据';
            throw error;
        }
    }
    return requestWithRetries(path, options, headers);
}

async function requestWithRetries(path, { method = 'get', data, signal, retries = 2 }, headers) {
    const url = `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
    let lastError;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
        throwIfAborted(signal);
        try {
            const requestHeaders = data !== undefined
                ? { 'Content-Type': 'application/json', ...headers }
                : headers;
            const response = await http.request({
                method,
                url,
                data,
                signal,
                proxy: getAxiosProxyConfig(),
                headers: requestHeaders,
                maxRedirects: headers.Authorization || headers.Cookie ? 0 : 5,
            });
            if (response.status < 200 || response.status >= 300) {
                throw responseError(response);
            }
            if (path.startsWith('/functions/') && response.data?.ok === false) {
                throw playbackError(response.data);
            }
            return response;
        } catch (error) {
            if (isAborted(error, signal)) throw error;
            lastError = error;
            if (attempt >= retries || !isRetryable(error)) throw error;
            await sleep(retryDelay(error, attempt), signal);
        }
    }

    throw lastError || new Error(`请求失败: ${path}`);
}

function normalizeLimit(value, fallback, maximum, name) {
    if (value == null) return fallback;
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`${name} 必须是正整数`);
    }
    return Math.min(limit, maximum);
}

function responseRows(data, label) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    if (Array.isArray(data?.results)) return data.results;
    throw new Error(`${label}接口返回格式无效`);
}

function cleanText(value) {
    return String(value ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function positiveNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
}

function nonNegativeNumber(value) {
    if (value == null || typeof value === 'boolean') return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
}

function formatEpisodeNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return String(value ?? '').trim();
    return Number.isInteger(number) ? String(number) : String(number);
}

function statusForAnime(anime) {
    if (anime?.is_finished === true) return '已完结';
    const current = positiveNumber(anime?.current_episodes);
    if (current != null) return `更新至${formatEpisodeNumber(current)}集`;
    return '未知';
}

function normalizeSearchResult(anime) {
    const id = String(anime?.id ?? '').trim();
    const title = cleanText(anime?.title || anime?.title_original || '');
    if (!/^\d+$/.test(id) || !title) return null;

    const currentEpisodes = positiveNumber(anime.current_episodes);
    const totalEpisodes = positiveNumber(anime.total_episodes);
    const episodeCount = currentEpisodes ?? totalEpisodes;
    const aliases = Array.isArray(anime.aliases)
        ? anime.aliases.map(cleanText).filter(Boolean)
        : [];

    const score = anime.bangumi_score == null ? null : Number(anime.bangumi_score);
    return {
        id,
        title,
        url: `${SITE}/anime/${id}`,
        status: statusForAnime(anime),
        episodeCount,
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
    const limit = normalizeLimit(options.limit, DEFAULT_LIMIT, MAX_SEARCH_LIMIT, 'limit');
    const response = await apiRequest('/rest/v1/rpc/search_animes', {
        method: 'post',
        signal: options.signal,
        data: {
            search_term: query,
            page_number: 1,
            items_per_page: limit,
            sort_by: 'view_count',
            sort_order: 'desc',
        },
    });
    return responseRows(response.data, '搜索').map(normalizeSearchResult).filter(Boolean).slice(0, limit);
}

function parseAnimeReference(input) {
    const series = input && typeof input === 'object' ? input : { id: input };
    const rawValue = series.id ?? series.animeId ?? series.seriesId ?? series.url;
    const raw = String(rawValue ?? '').trim();
    if (!raw) throw new Error('xifan 作品编号不能为空');

    let path = raw;
    if (/^https?:\/\//i.test(raw)) {
        let url;
        try {
            url = new URL(raw);
        } catch (_) {
            throw new Error(`非法 xifan URL: ${raw}`);
        }
        if (!SITE_HOSTS.has(url.hostname.toLowerCase())) {
            throw new Error(`xifan URL 域名不受支持: ${url.hostname}`);
        }
        path = url.pathname;
    }

    const match = path.match(/(?:^|\/)anime\/(\d+)(?:\/|$)/i) || path.match(/^(\d+)$/);
    if (!match) throw new Error(`非法 xifan 作品编号: ${raw}`);
    return { ...series, animeId: match[1] };
}

function contentRangeTotal(value) {
    const match = String(value || '').match(/\/(\d+|\*)$/);
    return match && match[1] !== '*' ? Number(match[1]) : null;
}

async function listEpisodes(input, options = {}) {
    const series = parseAnimeReference(input);
    const animeId = series.animeId;
    const maxEpisodes = normalizeLimit(
        options.maxEpisodes,
        DEFAULT_MAX_EPISODES,
        MAX_EPISODES,
        'maxEpisodes',
    );
    const query = new URLSearchParams({
        anime_id: `eq.${animeId}`,
        select: 'id,episode_number,title,kind,release_date,duration_seconds',
        order: 'episode_number.asc',
        limit: String(maxEpisodes + 1),
    });
    // 不发送 Prefer: count=exact，避免触发 Cloudflare WAF 返回 403。
    const response = await apiRequest(`/rest/v1/episodes?${query.toString()}`, {
        signal: options.signal,
    });
    const rows = responseRows(response.data, '分集');
    const validRows = rows.filter((episode) => positiveNumber(episode?.id) != null);
    const hasMore = validRows.length > maxEpisodes;
    const sorted = validRows
        .slice(0, maxEpisodes)
        .sort((a, b) => Number(a.episode_number) - Number(b.episode_number));
    const episodes = sorted.map((episode) => {
        const episodeId = String(episode.id);
        const episodeNumber = nonNegativeNumber(episode.episode_number);
        const order = episodeNumber == null ? null : formatEpisodeNumber(episodeNumber);
        const episodeTitle = cleanText(episode.title) || (order != null ? `第${order}集` : `剧集 ${episodeId}`);
        const pageUrl = `${SITE}/anime/${animeId}/play/${episodeId}`;
        return {
            id: episodeId,
            input: order == null ? `${animeId}-${episodeId}` : `${animeId}-${episodeId}-${order}`,
            episodeId,
            animeId,
            order,
            episodeNumber,
            title: episodeTitle,
            kind: episode.kind || null,
            releaseDate: episode.release_date || null,
            durationSeconds: positiveNumber(episode.duration_seconds),
            url: pageUrl,
        };
    });

    const countFromHeader = contentRangeTotal(response.headers?.['content-range']);
    const sourceCount = positiveNumber(
        series.currentEpisodes ?? series.current_episodes ?? series.episodeCount ?? series.total_episodes,
    );
    const episodeCount = countFromHeader ?? (hasMore
        ? (sourceCount != null && sourceCount > episodes.length ? sourceCount : episodes.length)
        : (episodes.length || sourceCount || 0));
    const status = series.status && series.status !== '未知'
        ? series.status
        : statusForAnime(series);

    return {
        id: animeId,
        animeId,
        title: cleanText(series.title) || animeId,
        url: `${SITE}/anime/${animeId}`,
        status,
        episodeCount,
        episodes,
        truncated: hasMore || episodeCount > episodes.length,
    };
}

async function episodes(input, options = {}) {
    return listEpisodes(input, options);
}

function parseDownloadInput(input) {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('xifan 下载编号不能为空');

    let text = raw;
    let sourceId = null;
    let animeId = null;
    let episodeNumber = null;
    if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) {
        let url;
        try {
            url = new URL(raw, SITE);
        } catch (_) {
            throw new Error(`非法 xifan 播放页 URL: ${raw}`);
        }
        if (!SITE_HOSTS.has(url.hostname.toLowerCase())) {
            throw new Error(`xifan URL 域名不受支持: ${url.hostname}`);
        }
        const match = url.pathname.match(/\/anime\/(\d+)\/play\/(\d+)/i);
        if (!match) throw new Error(`无法从 xifan 播放页提取番剧和剧集编号: ${raw}`);
        animeId = match[1];
        text = match[2];
        sourceId = positiveNumber(url.searchParams.get('source_id'));
    } else {
        const sourceMatch = text.match(/^(.*)@(\d+)$/);
        if (sourceMatch) {
            text = sourceMatch[1];
            sourceId = positiveNumber(sourceMatch[2]);
        }
        if (/^\d+$/.test(text)) {
            // 裸数字是 episodes 表中的 episode_id。
        } else {
            const compound = text.match(/^(\d+)-(\d+)(?:-(\d+(?:\.\d+)?))?$/);
            if (!compound) {
                throw new Error(`非法 xifan 下载编号: ${raw}，期望 episode_id 或 anime_id-episode_id-集序号`);
            }
            animeId = compound[1];
            text = compound[2];
            episodeNumber = compound[3] == null ? null : Number(compound[3]);
        }
    }

    const episodeId = positiveNumber(text);
    if (episodeId == null || !Number.isInteger(episodeId)) {
        throw new Error(`非法 xifan episode_id: ${text}`);
    }
    if (sourceId != null && !Number.isInteger(sourceId)) {
        throw new Error(`非法 xifan source_id: ${sourceId}`);
    }
    return { animeId, episodeId, episodeNumber, sourceId };
}

function withPlaybackRateLimit(task, signal) {
    const queued = playbackQueue.catch(() => undefined).then(async () => {
        const waitMs = Math.max(0, PLAYBACK_INTERVAL_MS - (Date.now() - lastPlaybackStartedAt));
        if (waitMs > 0) await sleep(waitMs, signal);
        throwIfAborted(signal);
        lastPlaybackStartedAt = Date.now();
        return task();
    });
    playbackQueue = queued.then(() => undefined, () => undefined);
    return queued;
}

const META_CACHE_TTL_MS = 10 * 60 * 1000;
const META_CACHE_MAX = 200;
const animeTitleCache = new Map();
const episodeMetaCache = new Map();

function readCache(cache, key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
        cache.delete(key);
        return undefined;
    }
    return entry.value;
}

function writeCache(cache, key, value) {
    if (cache.size >= META_CACHE_MAX) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, { value, expiresAt: Date.now() + META_CACHE_TTL_MS });
}

async function resolveXifanMeta(animeId, episodeId, signal) {
    let resolvedAnimeId = animeId || null;
    let animeTitle = null;
    let episodeTitle = null;
    let episodeNumber = null;

    if (episodeId) {
        const epKey = String(episodeId);
        let epMeta = readCache(episodeMetaCache, epKey);
        if (epMeta === undefined) {
            try {
                const query = new URLSearchParams({
                    id: `eq.${epKey}`,
                    select: 'id,anime_id,episode_number,title',
                    limit: '1',
                });
                const res = await apiRequest(`/rest/v1/episodes?${query.toString()}`, { signal, retries: 1 });
                const rows = responseRows(res.data, '分集');
                const row = rows[0] || null;
                epMeta = row ? {
                    animeId: row.anime_id != null ? String(row.anime_id).trim() : null,
                    episodeTitle: cleanText(row.title) || null,
                    episodeNumber: nonNegativeNumber(row.episode_number),
                } : null;
                if (epMeta) writeCache(episodeMetaCache, epKey, epMeta);
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') throw error;
                epMeta = null;
            }
        }
        if (epMeta) {
            if (!resolvedAnimeId && epMeta.animeId) resolvedAnimeId = epMeta.animeId;
            episodeTitle = epMeta.episodeTitle;
            episodeNumber = epMeta.episodeNumber;
        }
    }

    if (resolvedAnimeId) {
        const animeKey = String(resolvedAnimeId);
        let cachedTitle = readCache(animeTitleCache, animeKey);
        if (cachedTitle === undefined) {
            try {
                const query = new URLSearchParams({
                    id: `eq.${animeKey}`,
                    select: 'id,title,title_original',
                    limit: '1',
                });
                const res = await apiRequest(`/rest/v1/animes?${query.toString()}`, { signal, retries: 1 });
                const rows = responseRows(res.data, '番剧');
                const row = rows[0] || null;
                cachedTitle = cleanText(row?.title || row?.title_original || '') || null;
                if (cachedTitle) writeCache(animeTitleCache, animeKey, cachedTitle);
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') throw error;
                cachedTitle = null;
            }
        }
        animeTitle = cachedTitle;
    }

    return { animeId: resolvedAnimeId, animeTitle, episodeTitle, episodeNumber };
}

function normalizeMediaUrl(value) {
    const text = String(value || '').trim();
    try {
        const url = new URL(text);
        if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
    } catch (_) {
        // Turn invalid media URLs into a readable plugin error below.
    }
    throw new Error(`稀饭播放接口返回了无效媒体 URL: ${text.slice(0, 120) || '空地址'}`);
}

async function download(input, options = {}) {
    const parsed = parseDownloadInput(input);
    const signal = options.signal;
    throwIfAborted(signal);
    const requestBody = { action: 'fallback', episode_id: parsed.episodeId };
    if (parsed.sourceId != null) requestBody.source_id = parsed.sourceId;

    const response = await withPlaybackRateLimit(
        () => apiRequest('/functions/v1/issue-web-playback', {
            method: 'post',
            data: requestBody,
            signal,
            retries: 2,
        }),
        signal,
    );
    const payload = response.data;
    const candidates = Array.isArray(payload?.candidates) ? payload.candidates.filter(Boolean) : [];
    const selected = parsed.sourceId == null
        ? candidates[0]
        : candidates.find((candidate) => Number(candidate.source_id) === parsed.sourceId);
    if (parsed.sourceId != null && candidates.length > 0 && !selected) {
        throw new Error(`稀饭播放接口未返回 source_id=${parsed.sourceId} 的线路`);
    }
    let animeId = String(payload?.anime_id || parsed.animeId || '').trim() || null;
    let animeTitle = cleanText(payload?.anime_title || payload?.title || '') || null;
    let episodeTitle = cleanText(payload?.episode_title || '') || null;
    let episodeNumber = parsed.episodeNumber ?? nonNegativeNumber(payload?.episode_number);
    if (options.meta && options.resolveMeta && (!animeTitle || !episodeTitle || episodeNumber == null)) {
        const extra = await resolveXifanMeta(animeId, parsed.episodeId, signal);
        if (!animeId && extra.animeId) animeId = extra.animeId;
        if (!animeTitle && extra.animeTitle) animeTitle = extra.animeTitle;
        if (!episodeTitle && extra.episodeTitle) episodeTitle = extra.episodeTitle;
        if (episodeNumber == null && extra.episodeNumber != null) episodeNumber = extra.episodeNumber;
    }
    const pageTitle = episodeNumber == null ? null : `第${formatEpisodeNumber(episodeNumber)}集`;
    const buildSource = (candidate, mediaUrl) => {
        const sourceCode = String(candidate?.source_code || '').trim() || null;
        const pageUrl = animeId
            ? `${SITE}/anime/${animeId}/play/${parsed.episodeId}${sourceCode ? `?source=${encodeURIComponent(sourceCode)}` : ''}`
            : null;
        const isHls = payload?.resolved_action === 'hls' || /\.m3u8(?:[?#]|$)/i.test(mediaUrl);
        return {
            url: mediaUrl,
            pageUrl,
            pageTitle,
            sourceId: candidate?.source_id ?? null,
            sourceCode,
            sourceName: candidate?.source_name || null,
            expectedBytes: positiveNumber(candidate?.expected_bytes),
            expiresAt: positiveNumber(payload?.expires_at),
            resolvedAction: payload?.resolved_action || null,
            hls: isHls,
        };
    };

    const candidatePool = parsed.sourceId == null ? candidates : (selected ? [selected] : []);
    const usableCandidates = [];
    const seenUrls = new Set();
    for (const candidate of candidatePool) {
        try {
            const mediaUrl = normalizeMediaUrl(candidate?.url);
            if (seenUrls.has(mediaUrl)) continue;
            seenUrls.add(mediaUrl);
            usableCandidates.push(buildSource(candidate, mediaUrl));
        } catch (_) {}
    }

    let fallbackUrl = null;
    let fallbackError = null;
    if (payload?.url != null) {
        try {
            fallbackUrl = normalizeMediaUrl(payload.url);
        } catch (error) {
            fallbackError = error;
        }
    }

    if (parsed.sourceId != null) {
        const source = usableCandidates[0] || (fallbackUrl
            ? buildSource(selected || { source_id: parsed.sourceId }, fallbackUrl)
            : null);
        if (!source) {
            throw fallbackError || new Error(`稀饭播放接口未返回 source_id=${parsed.sourceId} 的有效线路`);
        }
        if (!options.meta) return source.url;
        return {
            ...source,
            animeTitle,
            episodeTitle,
            episodeNumber,
            animeId,
            episodeId: parsed.episodeId,
            candidates,
        };
    }

    const sources = usableCandidates.slice();
    if (fallbackUrl && !sources.some((source) => source.url === fallbackUrl)) {
        sources.push(buildSource(null, fallbackUrl));
    }
    if (sources.length === 0) {
        throw fallbackError || new Error('稀饭播放接口未返回有效下载线路');
    }

    if (!options.meta) return sources[0].url;
    return {
        urls: sources,
        url: sources[0].url,
        pageUrl: sources[0].pageUrl,
        pageTitle,
        animeTitle,
        episodeTitle,
        episodeNumber,
        animeId,
        episodeId: parsed.episodeId,
        sourceId: sources[0].sourceId,
        sourceCode: sources[0].sourceCode,
        sourceName: sources[0].sourceName,
        expectedBytes: sources[0].expectedBytes,
        expiresAt: positiveNumber(payload?.expires_at),
        resolvedAction: payload?.resolved_action || null,
        hls: sources[0].hls,
        candidates,
    };
}

module.exports = {
    credentials: {
        browser: {
            loginUrl: SITE,
            saveLogin: true,
            apiOrigin: API_BASE,
            check: { path: '/auth/v1/user', truthy: ['id'] },
            fetchInPage: async function (options) {
                // Supabase SSR may split this site's browser session across numbered cookies.
                const key = 'sb-rzmsnqblptbceicadbyd-auth-token';
                let value = (await cookieStore.get(key))?.value || '';
                if (!value) {
                    for (let i = 0; ; i++) {
                        const chunk = await cookieStore.get(key + '.' + i);
                        if (!chunk) break;
                        value += chunk.value;
                    }
                }
                if (!value) return { status: 401 };
                value = decodeURIComponent(value);
                if (value.startsWith('base64-')) {
                    const bytes = atob(value.slice(7).replace(/-/g, '+').replace(/_/g, '/'));
                    value = new TextDecoder().decode(Uint8Array.from(bytes, ch => ch.charCodeAt(0)));
                }
                const session = JSON.parse(value);
                const token = session?.access_token;
                if (!token) return { status: 401 };
                const headers = { apikey: options.apiKey, Authorization: 'Bearer ' + token };
                const response = await fetch(options.url, {
                    headers,
                    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000)
                });
                const credentials = { accessToken: token, refreshToken: session.refresh_token || null,
                    expireTime: session.expires_at ? String(session.expires_at) : null };
                return { status: response.status, data: await response.json().catch(() => null), credentials };
            },
            apiKey: API_KEY
        },
        label: '稀饭动漫',
        fields: [
            { key: 'refreshToken', type: 'token', label: '刷新令牌', help: '复制登录请求 /auth/v1/token 响应中的 refresh_token。' },
            { key: 'accessToken', type: 'token', label: '访问令牌', help: '可选，对应同一响应中的 access_token。' },
            { key: 'expireTime', type: 'text', label: '令牌到期时间', help: '可选，对应 expires_at（Unix 秒）。' },
        ],
    },
    download,
    search,
    episodes,
    listEpisodes,
    parseAnimeReference,
    parseDownloadInput,
    SITE,
    API_BASE,
};

if (require.main === module) {
    const arg = process.argv[2] || '121958';
    download(arg, { meta: true })
        .then((result) => console.log(JSON.stringify(result, null, 2)))
        .catch((error) => {
            console.error('[xifan] failed:', error.message);
            process.exit(1);
        });
}
