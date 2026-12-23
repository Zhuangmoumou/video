const { ffmpegIssues, cleanFfmpegErrorMessage } = require('./ffmpegLog');

function cleanLogRecord(record) {
    const message = String(record.message || '');
    const marker = '[FFmpeg stderr]';
    const match = /^(?:\[T\s+\d+\]\s*)?\[FFmpeg stderr\]\s*/.exec(message);
    if (match) {
        const content = message.slice(match[0].length);
        const issues = ffmpegIssues(content);
        if (!issues.length && !['WARN', 'WARNING', 'ERROR'].includes(record.level)) return null;
        const text = issues.length ? [...new Set(issues.map((issue) => issue.text))].join('\n') : content.trim();
        const level = issues.length ? (issues.some((issue) => issue.level === 'ERROR') ? 'ERROR' : 'WARN') : record.level;
        const index = String(record.raw || '').indexOf(marker);
        const prefix = index < 0 ? '' : record.raw.slice(0, index).replace(/\[(?:INFO|DEBUG|WARN(?:ING)?|ERROR)\]/, `[${level}]`);
        return { ...record, level, message: message.slice(0, message.indexOf(marker)) + marker + ' ' + text,
            raw: prefix + marker + ' ' + text };
    }
    if (/^\[(?:FFprobe|Task Error)\]/.test(message) && /\b(?:ffmpeg|ffprobe) version\b/.test(message)) {
        const stackStart = message.search(/\n\s+at /);
        const body = stackStart < 0 ? message : message.slice(0, stackStart);
        const clean = cleanFfmpegErrorMessage(body) + (stackStart < 0 ? '' : message.slice(stackStart));
        return { ...record, message: clean, raw: String(record.raw || '').replace(message, clean) };
    }
    return record;
}

function progressDetails(record) {
    if (!record || ['WARN', 'WARNING', 'ERROR', 'DEBUG'].includes(record.level)) return null;
    const message = String(record.message || '');
    if (!record.progressGroup && !message.includes('[进程]') && !String(record.raw || '').includes('⏳进度:')) return null;
    const match = /(下载|(?:裁剪)?压缩)\s*[:：]\s*(\d+(?:\.\d+)?)\s*%/.exec(message);
    if (!match) return null;
    const segment = /\[片段\s+(\d+)\/(\d+)/.exec(message);
    const code = record.code ?? /\[T\s+(\d+)\]/.exec(message)?.[1] ?? null;
    return { percent: Number(match[2]), key: JSON.stringify([String(record.id || '').split(':')[0],
        record.taskId || null, code, match[1], segment ? segment[0] : null]) };
}

function canMergeProgress(previous, next) {
    const left = progressDetails(previous), right = progressDetails(next);
    return Boolean(left && right && left.key === right.key && right.percent >= left.percent
        && ((!previous.progressGroup && !next.progressGroup) || previous.progressGroup === next.progressGroup));
}

async function *compactRecords(records, backward) {
    let latest = null;
    let edge = null;
    for await (const original of records) {
        const record = cleanLogRecord(original);
        if (!record) continue;
        if (latest && (backward ? canMergeProgress(record, edge) : canMergeProgress(edge, record))) {
            latest = backward ? { ...latest, startCursor: record.startCursor }
                : { ...record, startCursor: latest.startCursor };
        } else {
            if (latest) yield latest;
            latest = record;
        }
        edge = record;
    }
    if (latest) yield latest;
}

module.exports = { cleanLogRecord, progressDetails, canMergeProgress, compactRecords };
