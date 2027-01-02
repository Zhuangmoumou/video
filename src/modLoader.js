const { defineCredentials } = require('./modCredentials');
const fs = require('fs-extra');
const { MOD_DIR } = require('./config');
const { sanitizeModName } = require('./utils/validation');
const { extractNamingMeta } = require('./utils/filename');

function parseTimeToSeconds(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const text = String(value ?? '').trim();
    if (!text) return NaN;
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
    const parts = text.split(':').map(Number);
    if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n))) return NaN;
    return parts.reduce((total, part) => total * 60 + part, 0);
}

function normalizeCutRanges(value) {
    if (!value) return [];
    const isPair = Array.isArray(value) && value.length === 2
        && (typeof value[0] !== 'object' || value[0] == null)
        && (typeof value[1] !== 'object' || value[1] == null);
    const items = Array.isArray(value) && !isPair ? value : [value];
    const ranges = [];
    for (const item of items) {
        let start;
        let end;
        if (Array.isArray(item)) [start, end] = item;
        else if (item && typeof item === 'object') {
            start = item.start ?? item.from;
            end = item.end ?? item.to;
        } else continue;
        const s = parseTimeToSeconds(start);
        const e = parseTimeToSeconds(end);
        if (Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e > s) ranges.push({ start: s, end: e });
    }
    ranges.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const range of ranges) {
        const previous = merged.at(-1);
        if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
        else merged.push({ ...range });
    }
    return merged;
}

function pickText(...values) {
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const text = value.trim();
        if (text) return text;
    }
    return null;
}

function getModMetadata(value, defaults = {}, { allowGenericOrder = true } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return defaults;
    const refererUrl = pickText(value.pageUrl, value.referer, value.refererUrl, defaults.refererUrl);
    const pageTitle = pickText(value.pageTitle, value.title, value.vod_name, defaults.pageTitle);
    const cutValue = value.cutRanges ?? value.ffmpegCutRanges ?? value.cuts ?? value.cut;
    const cutRanges = cutValue == null ? (defaults.cutRanges || []) : normalizeCutRanges(cutValue);
    const naming = extractNamingMeta(value, { allowGenericOrder });
    const animeTitle = naming.animeName ?? defaults.animeTitle ?? null;
    const episodeTitle = naming.episodeName ?? defaults.episodeTitle ?? null;
    const episodeNumber = naming.episodeNumber ?? defaults.episodeNumber ?? null;
    return { refererUrl, pageTitle, cutRanges, animeTitle, episodeTitle, episodeNumber };
}

function normalizeModSource(value, defaults = {}) {
    if (typeof value === 'string') {
        const mediaUrl = value.trim();
        if (!mediaUrl) throw new Error('插件返回空 URL');
        return { mediaUrl, ...defaults };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`插件线路返回了不支持的类型: ${Array.isArray(value) ? 'array' : typeof value}`);
    }
    const mediaUrl = String(value.url || value.mediaUrl || '').trim();
    if (!mediaUrl) throw new Error('插件线路对象中缺少 url/mediaUrl');
    return { mediaUrl, ...getModMetadata(value, defaults, { allowGenericOrder: false }) };
}

function normalizeModResult(result) {
    if (result == null) throw new Error('插件返回空结果');

    let values;
    let defaults = {
        refererUrl: null,
        pageTitle: null,
        cutRanges: [],
        animeTitle: null,
        episodeTitle: null,
        episodeNumber: null
    };
    if (typeof result === 'string') {
        values = [result];
    } else if (Array.isArray(result)) {
        values = result;
    } else if (typeof result === 'object') {
        defaults = getModMetadata(result, defaults);
        const multiple = result.urls ?? result.mediaUrls;
        const urlValue = result.url ?? result.mediaUrl;
        values = Array.isArray(multiple)
            ? multiple
            : Array.isArray(urlValue)
                ? urlValue
                : [result];
    } else {
        throw new Error(`插件返回了不支持的类型: ${typeof result}`);
    }

    if (values.length === 0) throw new Error('插件未返回任何下载线路');
    const sources = values.map((value) => normalizeModSource(value, defaults));
    const first = sources[0];
    return { ...first, sources, meta: typeof result === 'object' ? result : null };
}

function createModLoader() {
    const mods = new Map();
    const searchMods = new Map();
    const credentials = new Map();
    const load = () => {
        credentials.clear();
        mods.clear();
        searchMods.clear();
        const files = fs.existsSync(MOD_DIR) ? fs.readdirSync(MOD_DIR).filter((file) => file.endsWith('.js')) : [];
        for (const file of files) {
            const name = file.replace(/\.js$/i, '');
            const fullPath = require('path').join(MOD_DIR, file);
            try {
                delete require.cache[require.resolve(fullPath)];
                const mod = require(fullPath);
                const entry = { name, file };
                if (typeof mod?.download === 'function') entry.download = mod.download.bind(mod);
                if (typeof mod?.search === 'function') entry.search = mod.search.bind(mod);
                if (typeof mod?.episodes === 'function') entry.episodes = mod.episodes.bind(mod);
                if (!entry.download && !entry.search) {
                    console.error(`[Mod] 跳过 ${file}: 未导出 download 或 search 函数`);
                    continue;
                }
                if (mod.credentials !== undefined) {
                    try {
                        credentials.set(name, defineCredentials(name, mod.credentials));
                    } catch (error) {
                        console.error(`[Mod] 跳过 ${file} 的凭据声明: ${error.message}`);
                    }
                }
                if (entry.download) mods.set(name, entry);
                if (entry.search) searchMods.set(name, entry);
                const capabilities = [entry.download && 'download', entry.search && 'search', entry.episodes && 'episodes']
                    .filter(Boolean).join(', ');
                console.log(`[Mod] 已加载插件: ${name} (${file}; ${capabilities})`);
            } catch (error) {
                console.error(`[Mod] 加载失败 ${file}:`, error?.message || error);
            }
        }
        console.log(`[Mod] 共加载 ${mods.size} 个插件: ${[...mods.keys()].join(', ') || '无'}`);
        console.log(`[Mod] 搜索能力 ${searchMods.size} 个: ${[...searchMods.keys()].join(', ') || '无'}`);
    };
    const get = (name) => {
        const normalized = sanitizeModName(name);
        if (!normalized) return null;
        const mod = mods.get(normalized);
        if (!mod) throw new Error(`未找到插件: ${normalized}（已加载: ${[...mods.keys()].join(', ') || '无'}）`);
        return mod;
    };
    const getSearch = (name) => {
        const normalized = sanitizeModName(name);
        if (!normalized) return null;
        const mod = searchMods.get(normalized);
        if (!mod) throw new Error(`未找到搜索插件: ${normalized}（已加载: ${[...searchMods.keys()].join(', ') || '无'}）`);
        return mod;
    };
    return { mods, searchMods, credentials, load, get, getSearch };
}

module.exports = { createModLoader, normalizeModResult, normalizeCutRanges, parseTimeToSeconds };
