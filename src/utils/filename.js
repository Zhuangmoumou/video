const NAMING_MODES = Object.freeze(['default', 'anime']);
const DEFAULT_NAMING_MODE = 'default';
const MAX_FILENAME_BASE_BYTES = 180;

const NAMING_ALIASES = Object.freeze(Object.assign(Object.create(null), {
    default: 'default',
    legacy: 'default',
    none: 'default',
    off: 'default',
    false: 'default',
    '0': 'default',
    anime: 'anime',
    episode: 'anime',
    title: 'anime',
    bangumi: 'anime',
    on: 'anime',
    true: 'anime',
    '1': 'anime'
}));

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F\u200B-\u200D\uFEFF\u202A-\u202E\u2066-\u2069]/g;
const ILLEGAL_PATH_CHARS_RE = /[/\\:*?"<>|]/g;

const CHINESE_DIGITS = Object.freeze({
    '零': 0, '〇': 0,
    '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9
});

function parseSimpleChineseInt(text) {
    if (!text || typeof text !== 'string') return null;
    const raw = text.trim();
    if (!raw || !/^[零〇一二两兩三四五六七八九十百千]+$/.test(raw)) return null;
    if (raw === '零' || raw === '〇') return 0;

    let total = 0;
    let current = 0;
    let seenUnit = false;
    for (const ch of raw) {
        if (ch in CHINESE_DIGITS) {
            current = CHINESE_DIGITS[ch];
        } else if (ch === '十') {
            seenUnit = true;
            total += (current || 1) * 10;
            current = 0;
        } else if (ch === '百') {
            seenUnit = true;
            if (current === 0) return null;
            total += current * 100;
            current = 0;
        } else if (ch === '千') {
            seenUnit = true;
            if (current === 0) return null;
            total += current * 1000;
            current = 0;
        } else {
            return null;
        }
    }
    if (!seenUnit && raw.length > 1) {
        let value = 0;
        for (const ch of raw) {
            if (!(ch in CHINESE_DIGITS)) return null;
            value = value * 10 + CHINESE_DIGITS[ch];
        }
        return value;
    }
    return total + current;
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeNamingMode(value, fallback = DEFAULT_NAMING_MODE) {
    if (value == null || value === '') return fallback;
    if (typeof value === 'boolean') return value ? 'anime' : 'default';
    if (typeof value !== 'string' && typeof value !== 'number') {
        throw new Error(`不支持的命名模式: ${String(value)}`);
    }
    const raw = String(value).trim();
    if (!raw) return fallback;
    const mode = NAMING_ALIASES[raw.toLowerCase()];
    if (!mode) throw new Error(`不支持的命名模式: ${raw}`);
    return mode;
}

function pickNonEmptyText(...values) {
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const text = value.trim();
        if (text) return text;
    }
    return null;
}

function pickEpisodeNumber(...values) {
    for (const value of values) {
        if (value == null) continue;
        if (typeof value === 'number') {
            if (Number.isFinite(value) && value >= 0) return value;
            continue;
        }
        if (typeof value !== 'string') continue;
        const text = value.trim();
        if (text) return text;
    }
    return null;
}

function extractNamingMeta(source, { allowGenericOrder = true } = {}) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return { animeName: null, episodeName: null, episodeNumber: null };
    }
    return {
        animeName: pickNonEmptyText(
            source.animeName,
            source.animeTitle,
            source.seriesName,
            source.seriesTitle,
            source.videoTitle,
            source.workTitle
        ),
        episodeName: pickNonEmptyText(
            source.episodeName,
            source.episodeTitle,
            source.epTitle,
            source.epName
        ),
        episodeNumber: allowGenericOrder
            ? pickEpisodeNumber(
                source.episodeNumber,
                source.episodeOrder,
                source.epNo,
                source.order,
                source.episode
            )
            : pickEpisodeNumber(
                source.episodeNumber,
                source.episodeOrder,
                source.epNo,
                source.episode
            )
    };
}

function mergeNamingMeta(primary, secondary) {
    const a = extractNamingMeta(primary);
    const b = extractNamingMeta(secondary);
    return {
        animeName: a.animeName ?? b.animeName ?? null,
        episodeName: a.episodeName ?? b.episodeName ?? null,
        episodeNumber: a.episodeNumber ?? b.episodeNumber ?? null
    };
}

function hasNamingMeta(meta) {
    const normalized = extractNamingMeta(meta);
    return Boolean(normalized.animeName || normalized.episodeName || normalized.episodeNumber != null);
}

function sanitizeFileNameSegment(value) {
    if (value == null) return '';
    return String(value)
        .normalize('NFC')
        .replace(CONTROL_AND_BIDI_RE, '')
        .replace(ILLEGAL_PATH_CHARS_RE, '_')
        .replace(/\.{2,}/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/\s*_\s*/g, '_')
        .replace(/_+/g, '_')
        .replace(/^[\s._-]+|[\s._-]+$/g, '');
}

function parseNumericEpisode(value) {
    if (value == null) return null;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value < 0) return null;
        return value;
    }
    const raw = String(value).trim();
    if (!raw) return null;
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
        const num = Number(raw);
        return Number.isFinite(num) && num >= 0 ? num : null;
    }
    const wrapped = raw.match(/^(?:第\s*(\d+(?:\.\d+)?)\s*[集话話回期幕篇]|(?:ep|episode|e|#)\s*(\d+(?:\.\d+)?))$/i);
    if (wrapped) {
        const num = Number(wrapped[1] ?? wrapped[2]);
        return Number.isFinite(num) && num >= 0 ? num : null;
    }
    const cnMatch = raw.match(/^第\s*([零〇一二两兩三四五六七八九十百千]+)\s*[集话話回期幕篇]$/);
    if (cnMatch) {
        return parseSimpleChineseInt(cnMatch[1]);
    }
    return null;
}

function formatEpisodeNumberPadded(value, padWidth = 2) {
    if (value == null || value === '') return '';
    const num = parseNumericEpisode(value);
    if (num != null) {
        const normalized = String(num);
        const [intPart, fracPart] = normalized.split('.');
        const padded = intPart.padStart(padWidth, '0');
        return fracPart ? `${padded}.${fracPart}` : padded;
    }
    return sanitizeFileNameSegment(value);
}

function isSameText(a, b) {
    if (!a || !b) return false;
    return String(a).normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
        === String(b).normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function stripLeadingAnimeName(episodeName, animeName) {
    if (!episodeName || !animeName) return episodeName;
    const ep = String(episodeName).normalize('NFC').trim();
    const anime = String(animeName).normalize('NFC').trim();
    if (!ep || !anime) return ep;
    if (isSameText(ep, anime)) return '';
    const prefixRe = new RegExp(`^${escapeRegExp(anime)}(?:[\\s:：\\-—·|]+)(.+)$`, 'i');
    const match = ep.match(prefixRe);
    return match ? match[1].trim() : ep;
}

function extractLeadingEpisodeToken(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;

    // 匹配: 第01集 / 第 1 话 / 第一集 / EP01 / Episode 1 / E01 / #01 / 01
    const patterns = [
        /^第\s*(\d+(?:\.\d+)?)\s*[集话話回期幕篇](?:$|([\s:：\-—·.|、]+)(.*)$)/i,
        /^第\s*([零〇一二两兩三四五六七八九十百千]+)\s*[集话話回期幕篇](?:$|([\s:：\-—·.|、]+)(.*)$)/,
        /^(?:episode|ep|e|#)\s*\.?\s*(\d+(?:\.\d+)?)(?:$|([\s:：\-—·.|、]+)(.*)$)/i,
        /^(\d+(?:\.\d+)?)(?:$|([\s:：\-—·|、]+)(.*)$)/
    ];

    for (let i = 0; i < patterns.length; i += 1) {
        const match = raw.match(patterns[i]);
        if (!match) continue;
        const parsedNum = i === 1 ? parseSimpleChineseInt(match[1]) : Number(match[1]);
        if (parsedNum == null || !Number.isFinite(parsedNum)) continue;
        const rest = match[3] ? match[3].trim() : '';
        return { number: parsedNum, rest };
    }
    return null;
}

function dedupeEpisodeName(episodeName, episodeNumber, animeName = null) {
    if (!episodeName) return '';
    let text = stripLeadingAnimeName(episodeName, animeName);
    if (!text) return '';

    const targetNum = parseNumericEpisode(episodeNumber);
    if (targetNum != null) {
        const token = extractLeadingEpisodeToken(text);
        if (token && token.number === targetNum) {
            text = token.rest;
        }
    } else if (episodeNumber != null && isSameText(text, String(episodeNumber))) {
        return '';
    }

    if (animeName && isSameText(text, animeName)) return '';
    return text;
}

function truncateUtf8(value, maxBytes) {
    if (!value || maxBytes <= 0) return '';
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
    let out = '';
    let used = 0;
    for (const ch of value) {
        const bytes = Buffer.byteLength(ch, 'utf8');
        if (used + bytes > maxBytes) break;
        out += ch;
        used += bytes;
    }
    return out.replace(/[\s._-]+$/g, '');
}

function fitPartsToBytes(parts, maxBytes) {
    // parts: [{ key, text }]，按原顺序以 '-' 拼接；优先保住集数，避免多集截断后撞名或破坏排序
    const nonEmpty = parts.filter((item) => item.text);
    if (!nonEmpty.length) return '';
    const joined = nonEmpty.map((item) => item.text).join('-');
    if (Buffer.byteLength(joined, 'utf8') <= maxBytes) return joined;

    const sepBytes = Math.max(0, nonEmpty.length - 1);
    let remaining = Math.max(1, maxBytes - sepBytes);
    const result = new Map();

    const epEntry = nonEmpty.find((item) => item.key === 'episodeNumber');
    if (epEntry) {
        const epText = truncateUtf8(epEntry.text, Math.min(24, remaining));
        result.set('episodeNumber', epText);
        remaining = Math.max(0, remaining - Buffer.byteLength(epText, 'utf8'));
    }

    const others = nonEmpty.filter((item) => item.key !== 'episodeNumber');
    if (others.length === 1) {
        result.set(others[0].key, truncateUtf8(others[0].text, remaining));
    } else if (others.length === 2) {
        const [first, second] = others;
        const firstBytes = Buffer.byteLength(first.text, 'utf8');
        const secondBytes = Buffer.byteLength(second.text, 'utf8');
        const firstCap = Math.floor(remaining * 0.6);
        const secondCap = remaining - firstCap;

        if (firstBytes <= firstCap) {
            result.set(first.key, first.text);
            result.set(second.key, truncateUtf8(second.text, remaining - firstBytes));
        } else if (secondBytes <= secondCap) {
            result.set(second.key, second.text);
            result.set(first.key, truncateUtf8(first.text, remaining - secondBytes));
        } else {
            result.set(first.key, truncateUtf8(first.text, firstCap));
            result.set(second.key, truncateUtf8(second.text, secondCap));
        }
    }

    return nonEmpty
        .map((item) => result.get(item.key) || '')
        .filter(Boolean)
        .join('-');
}

function guardReservedName(base, maxBytes = MAX_FILENAME_BASE_BYTES) {
    if (!base) return '';
    if (!WINDOWS_RESERVED_NAME.test(base)) return base;
    const dotIdx = base.indexOf('.');
    if (dotIdx === -1) {
        const guarded = `${base}_`;
        return Buffer.byteLength(guarded, 'utf8') <= maxBytes
            ? guarded
            : truncateUtf8(`_${base}`, maxBytes);
    }
    const prefix = `${base.slice(0, dotIdx)}_`;
    const rest = base.slice(dotIdx);
    const candidate = `${prefix}${rest}`;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
    const allowedRest = maxBytes - Buffer.byteLength(prefix, 'utf8');
    if (allowedRest <= 1) return truncateUtf8(prefix, maxBytes);
    const truncatedRest = truncateUtf8(rest, allowedRest);
    return truncatedRest && truncatedRest !== '.' ? `${prefix}${truncatedRest}` : prefix;
}

function textMentionsEpisodeNumber(text, episodeNumber) {
    const clean = String(text || '').trim();
    if (!clean || episodeNumber == null || episodeNumber === '') return false;
    const targetNum = parseNumericEpisode(episodeNumber);
    if (targetNum != null) {
        const matches = clean.matchAll(/(?:第\s*(\d+(?:\.\d+)?)\s*[集话話回期幕篇]|(?:episode|ep|e|#)\s*\.?\s*(\d+(?:\.\d+)?)|(?:^|[\s\-_·|])(\d+(?:\.\d+)?)(?:$|[\s\-_·|]))/gi);
        for (const match of matches) {
            const raw = match[1] ?? match[2] ?? match[3];
            if (raw != null && Number(raw) === targetNum) return true;
        }
        const cnMatches = clean.matchAll(/第\s*([零〇一二两兩三四五六七八九十百千]+)\s*[集话話回期幕篇]/g);
        for (const match of cnMatches) {
            if (parseSimpleChineseInt(match[1]) === targetNum) return true;
        }
        return false;
    }
    const token = sanitizeFileNameSegment(episodeNumber);
    if (!token) return false;
    return new RegExp(`(?:^|[\\s\\-_·|])${escapeRegExp(token)}(?:$|[\\s\\-_·|])`, 'i').test(clean);
}

function buildAnimeFileName({
    animeName = null,
    episodeName = null,
    episodeNumber = null,
    pageTitle = null,
    fallbackBase = 'video',
    maxBaseBytes = MAX_FILENAME_BASE_BYTES
} = {}) {
    const anime = sanitizeFileNameSegment(animeName);
    const epNum = formatEpisodeNumberPadded(episodeNumber);
    const dedupedEpisode = dedupeEpisodeName(episodeName, episodeNumber, animeName);
    const epName = sanitizeFileNameSegment(dedupedEpisode);

    let base = '';
    if (anime || epName) {
        base = fitPartsToBytes([
            { key: 'animeName', text: anime },
            { key: 'episodeNumber', text: epNum },
            { key: 'episodeName', text: epName }
        ], maxBaseBytes);
    } else {
        const cleanPageTitle = sanitizeFileNameSegment(pageTitle);
        const pageTitleIsSubstantive = Boolean(
            cleanPageTitle && (!epNum || dedupeEpisodeName(cleanPageTitle, episodeNumber))
        );
        if (pageTitleIsSubstantive) {
            base = epNum && !textMentionsEpisodeNumber(cleanPageTitle, episodeNumber)
                ? fitPartsToBytes([
                    { key: 'animeName', text: cleanPageTitle },
                    { key: 'episodeNumber', text: epNum }
                ], maxBaseBytes)
                : truncateUtf8(cleanPageTitle, maxBaseBytes);
        } else {
            const cleanFallback = sanitizeFileNameSegment(fallbackBase) || 'video';
            base = epNum && !textMentionsEpisodeNumber(cleanFallback, episodeNumber)
                ? fitPartsToBytes([
                    { key: 'animeName', text: cleanFallback },
                    { key: 'episodeNumber', text: epNum }
                ], maxBaseBytes)
                : truncateUtf8(cleanFallback, maxBaseBytes);
        }
    }

    if (!base) {
        base = truncateUtf8(sanitizeFileNameSegment(fallbackBase) || 'video', maxBaseBytes);
    }

    base = guardReservedName(base, maxBaseBytes) || 'video';
    return `${base}.mp4`;
}

function disambiguateFileName(fileName, usedLowerNames, maxBaseBytes = MAX_FILENAME_BASE_BYTES) {
    if (!usedLowerNames || typeof usedLowerNames.has !== 'function') return fileName;
    const extMatch = String(fileName || '').match(/(\.[^.]+)$/);
    const ext = extMatch ? extMatch[1] : '.mp4';
    const rawBase = extMatch ? fileName.slice(0, -ext.length) : String(fileName || 'video');

    if (!usedLowerNames.has(fileName.toLowerCase())) return fileName;
    for (let suffixNum = 2; suffixNum < 10000; suffixNum += 1) {
        const suffix = `_${suffixNum}`;
        const suffixBytes = Buffer.byteLength(suffix, 'utf8');
        const trimmedBase = truncateUtf8(rawBase, Math.max(1, maxBaseBytes - suffixBytes)) || 'video';
        const candidateBase = guardReservedName(`${trimmedBase}${suffix}`, maxBaseBytes) || `video${suffix}`;
        const candidate = `${candidateBase}${ext}`;
        if (!usedLowerNames.has(candidate.toLowerCase())) return candidate;
    }
    return `${truncateUtf8(rawBase, Math.max(1, maxBaseBytes - 10))}_${Date.now()}${ext}`;
}

module.exports = {
    NAMING_MODES,
    DEFAULT_NAMING_MODE,
    MAX_FILENAME_BASE_BYTES,
    normalizeNamingMode,
    extractNamingMeta,
    mergeNamingMeta,
    hasNamingMeta,
    sanitizeFileNameSegment,
    formatEpisodeNumberPadded,
    dedupeEpisodeName,
    truncateUtf8,
    buildAnimeFileName,
    disambiguateFileName
};
