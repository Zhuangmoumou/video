const { StringDecoder } = require('string_decoder');

function ffmpegIssueLevel(text) {
    const explicit = /\[(trace|debug|verbose|info|warning|warn|error|fatal|panic)\]/i.exec(text);
    if (explicit) {
        if (/^(?:error|fatal|panic)$/i.test(explicit[1])) return 'ERROR';
        return /^warn/i.test(explicit[1]) ? 'WARN' : null;
    }
    if (/^(?:(?:ffmpeg|ffprobe) version|built with|configuration:|lib(?:avutil|avcodec|avformat|avdevice|avfilter|swscale|swresample|postproc)\s)/i.test(text)) return null;
    if (/\[(?:error|fatal|panic)\]|\b(?:error|failed|invalid|no such file|permission denied|unable to|could not|cannot|not found|unrecognized|unsupported|not supported|unknown (?:encoder|decoder|filter|format)|no space left|out of memory|matches no streams)\b/i.test(text)) return 'ERROR';
    if (/\[(?:warning|warn)\]|\b(?:warning|deprecated|non[- ]monoton\w*|corrupt\w*|backward in time|past duration)\b/i.test(text)) return 'WARN';
    return null;
}

function ffmpegIssues(value) {
    return String(value || '').split(/\r\n|\r|\n/).map((line) => {
        const text = line.trim();
        return { text, level: ffmpegIssueLevel(text) };
    }).filter((issue) => issue.level);
}

function logFfmpegStderr(value) {
    const issues = ffmpegIssues(value);
    for (const { text, level } of issues) {
        console[level === 'ERROR' ? 'error' : 'warn']('[FFmpeg stderr]', text);
    }
    return issues;
}

function cleanFfmpegErrorMessage(message, stderr = '') {
    const lines = String(message || '').trim().split(/\r\n|\r|\n/);
    const first = lines.find((line) => line.trim()) || 'FFmpeg 执行失败';
    const details = ffmpegIssues(stderr + '\n' + lines.slice(1).join('\n')).map((issue) => issue.text);
    return [...new Set([first, ...details])].join('\n');
}

function sanitizeFfmpegError(error, stderr = '') {
    const previous = error.message || String(error);
    const header = `${error.name || 'Error'}: ${previous}`;
    const frames = error.stack?.startsWith(header) ? error.stack.slice(header.length) : '';
    error.message = cleanFfmpegErrorMessage(previous, stderr);
    if (error.stack) error.stack = `${error.name || 'Error'}: ${error.message}${frames}`;
    return error;
}

function createFfmpegStderrLogger() {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const recentIssues = new Set();
    const emit = (line) => {
        for (const issue of logFfmpegStderr(line)) {
            recentIssues.delete(issue.text);
            recentIssues.add(issue.text);
            if (recentIssues.size > 20) recentIssues.delete(recentIssues.values().next().value);
        }
    };
    const write = (chunk) => {
        pending += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
        const lines = pending.split(/\r\n|\r|\n/);
        pending = lines.pop();
        for (const line of lines) emit(line);
    };
    const flush = () => {
        write(decoder.end());
        emit(pending);
        pending = '';
    };
    return { write, flush, summary: () => [...recentIssues].join('\n') };
}

module.exports = { ffmpegIssues, cleanFfmpegErrorMessage, sanitizeFfmpegError,
    logFfmpegStderr, createFfmpegStderrLogger };
