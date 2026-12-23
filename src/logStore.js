function formatArg(arg) {
    if (typeof arg !== 'object' || arg === null) return String(arg);
    try { return JSON.stringify(arg); } catch (_) { return String(arg); }
}

const fs = require('fs-extra');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const { DATA_DIR } = require('./config');
const { cleanLogRecord, progressDetails, canMergeProgress, compactRecords } = require('./utils/logPresentation');

async function *reverseLines(file, start, end) {
    const handle = await fs.promises.open(file, 'r');
    let position = end;
    let carry = Buffer.alloc(0);
    try {
        while (position > start) {
            const size = Math.min(64 * 1024, position - start);
            position -= size;
            const block = Buffer.alloc(size);
            const { bytesRead } = await handle.read(block, 0, size, position);
            const buffer = Buffer.concat([block.subarray(0, bytesRead), carry]);
            let last = buffer.length;
            for (let i = buffer.length - 1; i >= 0; i--) {
                if (buffer[i] !== 10) continue;
                if (i + 1 < last) yield { line: buffer.subarray(i + 1, last).toString(),
                    start: position + i + 1, end: position + last + 1 };
                last = i;
            }
            carry = buffer.subarray(0, last);
        }
        if (carry.length) yield { line: carry.toString(), start, end: start + carry.length + 1 };
    } finally { await handle.close(); }
}

function createLogStore(limit = 85, taskStore = null) {
    const entries = [];
    const records = [];
    const directory = path.join(DATA_DIR, 'logs');
    fs.ensureDirSync(directory);
    const prefix = `${Date.now()}-${crypto.randomUUID()}`;
    let segment = 0;
    let offset = 0;
    let ordinal = 0;
    let chain = Promise.resolve();
    let failure = null;
    let pendingProgress = null;
    let lastProgress = null;
    const activeTasks = new Set();
    let readers = 0;
    let pruning = null;
    const fileName = () => `${prefix}-${String(segment).padStart(4, '0')}.jsonl`;
    const cursor = (file, position) => Buffer.from(JSON.stringify({ file, offset: position })).toString('base64url');
    const decode = (value) => {
        if (!value) return null;
        let parsed;
        try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString()); } catch (_) { throw new Error('日志游标无效'); }
        if (!/^[a-zA-Z0-9-]+\.jsonl$/.test(parsed.file || '') || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0) {
            throw new Error('日志游标无效');
        }
        return parsed;
    };

    async function flush() {
        commitProgress();
        const end = { file: fileName(), offset };
        await chain;
        if (failure) throw failure;
        return end;
    }

    function prune() {
        if (pruning) return pruning;
        if (activeTasks.size || readers) return Promise.resolve();
        pruning = (async () => {
            const files = (await fs.readdir(directory)).filter((file) => file.endsWith('.jsonl')).sort();
            const cutoff = Date.now() - 7 * 86400000;
            for (let i = 0; i < files.length; i++) {
                if (activeTasks.size || readers) break;
                if (files[i] === fileName()) continue;
                const stat = await fs.stat(path.join(directory, files[i]));
                if (stat.mtimeMs < cutoff || i < files.length - 128) await fs.remove(path.join(directory, files[i]));
            }
        })().finally(() => { pruning = null; });
        return pruning;
    }

    function persist(record) {
        const { startCursor, cursor: endCursor, pending, ...stored } = record;
        const data = JSON.stringify(stored) + '\n';
        const bytes = Buffer.byteLength(data);
        if (offset && offset + bytes > 10 * 1024 * 1024) {
            segment++; offset = 0;
            prune().catch((error) => process.stderr.write(`[Log retention] ${error.message}\n`));
        }
        const file = fileName();
        record.startCursor = cursor(file, offset);
        offset += bytes;
        record.cursor = cursor(file, offset);
        delete record.pending;
        chain = chain.then(() => fs.appendFile(path.join(directory, file), data, { mode: 0o600 })).catch((error) => {
            if (!failure) process.stderr.write(`[Log store] ${error.message}\n`);
            failure = error;
        });
    }

    function commitProgress() {
        if (!pendingProgress) return;
        const record = pendingProgress;
        pendingProgress = null;
        persist(record);
    }

    const add = (type, args) => {
        const message = args.map(formatArg).join(' ');
        const isProgress = message.includes('[进程]');
        const cleanMessage = message.replace('[进程] ', '');
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const time = `${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
        const line = `[${time}] [${type}] ${isProgress ? '⏳进度: ' : ''}${cleanMessage}`;
        const context = taskStore?.context.getStore() || {};
        const record = cleanLogRecord({ id: `${prefix}:${++ordinal}`, time: now.toISOString(), level: type,
            taskId: context.taskId || null, code: context.code ?? null, message, raw: line });
        if (!record) return;
        const progress = progressDetails(record);
        if (progress) {
            const previous = progressDetails(lastProgress);
            record.progressGroup = previous && previous.key === progress.key && progress.percent >= previous.percent
                ? lastProgress.progressGroup : record.id;
            if (pendingProgress && !canMergeProgress(pendingProgress, record)) commitProgress();
            pendingProgress = record;
            lastProgress = record;
            // Live progress is not a durable record yet; its cursor points to the committed end.
            record.startCursor = record.cursor = cursor(fileName(), offset);
            record.pending = true;
        } else {
            commitProgress();
            lastProgress = null;
            persist(record);
        }
        const previous = records.at(-1);
        const merge = canMergeProgress(previous, record);
        if (merge && entries.at(-1) === previous.raw) entries[entries.length - 1] = record.raw;
        else entries.push(record.raw);
        while (entries.length > limit) entries.shift();
        if (merge) records[records.length - 1] = record;
        else records.push(record);
        while (records.length > 256) records.shift();
        taskStore?.publish('logs', 'log.append', record, record.taskId);
    };

    async function readPage(options = {}) {
        if (options.taskIds != null && (!Array.isArray(options.taskIds) || options.taskIds.length > 32
            || options.taskIds.some((id) => typeof id !== 'string'))) throw new Error('任务 ID 无效');
        const taskIds = new Set(options.taskIds || []);
        const matches = (record) => (!options.taskId || record.taskId === options.taskId)
            && (!taskIds.size || taskIds.has(record.taskId)) && (!options.level || record.level === options.level);
        const committedEnd = await flush();
        const files = (await fs.readdir(directory)).filter((file) => /^[a-zA-Z0-9-]+\.jsonl$/.test(file)).sort();
        const after = decode(options.after);
        const before = decode(options.before);
        const until = decode(options.until) || committedEnd;
        const requested = [after, before, decode(options.until)].filter(Boolean);
        const truncated = requested.some((position) => !files.includes(position.file));
        const count = Math.max(1, Math.min(500, Number(options.limit) || 100));
        const maxBytes = Math.max(4096, Math.min(256 * 1024, Number(options.maxBytes) || 128 * 1024));
        const backward = options.direction === 'backward' || Boolean(before);
        const found = [];
        let foundBytes = 0;
        let more = false;
        let lastScanned = null;
        async function *scan() {
            for (const file of backward ? [...files].reverse() : files) {
                if (file > until.file || before && file > before.file) { if (backward) continue; else break; }
                if (after && file < after.file) { if (backward) break; else continue; }
                const stat = await fs.stat(path.join(directory, file));
                const start = after?.file === file ? Math.min(after.offset, stat.size) : 0;
                let end = file === until.file ? Math.min(stat.size, until.offset) : stat.size;
                if (before?.file === file) end = Math.min(end, before.offset);
                if (end <= start) continue;
                if (backward) {
                    for await (const line of reverseLines(path.join(directory, file), start, end)) {
                        lastScanned = cursor(file, line.start);
                        let record;
                        try { record = JSON.parse(line.line); } catch (_) { continue; }
                        yield { ...record, startCursor: lastScanned, cursor: cursor(file, line.end) };
                    }
                    continue;
                }
                const stream = fs.createReadStream(path.join(directory, file), { start, end: end - 1 });
                const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
                let position = start;
                try {
                    for await (const line of lines) {
                        const lineStart = position;
                        position += Buffer.byteLength(line) + 1;
                        lastScanned = cursor(file, position);
                        let record;
                        try { record = JSON.parse(line); } catch (_) { continue; }
                        yield { ...record, startCursor: cursor(file, lineStart), cursor: lastScanned };
                    }
                } finally { lines.close(); stream.destroy(); }
            }
        }
        // Group before filtering so intervening tasks, phases and issues remain boundaries.
        for await (const record of compactRecords(scan(), backward)) {
            if (!matches(record)) continue;
            const bytes = Buffer.byteLength(JSON.stringify(record));
            if (found.length && (found.length >= count || foundBytes + bytes > maxBytes)) { more = true; break; }
            found.push({ record, bytes }); foundBytes += bytes;
        }
        if (backward) found.reverse();
        return { entries: found.map(({ record }) => record), hasMore: more, truncated,
            nextCursor: (backward ? found[0]?.record.startCursor : found.at(-1)?.record.cursor) || lastScanned,
            endCursor: cursor(until.file, until.offset), error: failure?.message || null };
    }

    async function read(options = {}) {
        readers++;
        try { await pruning; return await readPage(options); } finally { readers--; }
    }

    async function exportLogs(options, outputDirectory) {
        readers++;
        try {
        await pruning;
        const committedEnd = await flush();
        const end = cursor(committedEnd.file, committedEnd.offset);
        const name = `logs-${crypto.randomUUID()}.${options.format === 'jsonl' ? 'jsonl' : 'txt'}`;
        const target = path.join(outputDirectory, 'logs', name);
        await fs.ensureDir(path.dirname(target));
        const handle = await fs.promises.open(target, 'wx', 0o600);
        let after = null;
        try {
            while (true) {
                const page = await read({ ...options, before: null, direction: 'forward', after, until: end, limit: 500 });
                for (const record of page.entries) {
                    await handle.write(options.format === 'jsonl' ? JSON.stringify(record) + '\n' : record.raw + '\n');
                }
                if (!page.hasMore || !page.nextCursor || page.nextCursor === after) break;
                after = page.nextCursor;
            }
        } finally { await handle.close(); }
        return { name, href: `/dl/logs/${encodeURIComponent(name)}`, bytes: (await fs.stat(target)).size, endCursor: end };
        } finally { readers--; }
    }

    prune().catch((error) => process.stderr.write(`[Log retention] ${error.message}\n`));
    return {
        add,
        flush, read, exportLogs,
        snapshot: () => records.slice(-100),
        setActiveTask(id, active) {
            if (active) activeTasks.add(id);
            else {
                if (pendingProgress?.taskId === id) commitProgress();
                activeTasks.delete(id);
                prune().catch((error) => process.stderr.write(`[Log retention] ${error.message}\n`));
            }
        },
        clearProgress: () => {
            for (let i = entries.length - 1; i >= 0; i--) {
                if (entries[i].includes('⏳进度:')) entries.splice(i, 1);
            }
        },
        clear: () => { entries.splice(0, entries.length); records.splice(0, records.length); },
        list: () => entries.slice(),
        recent: (count) => entries.slice(-count)
    };
}

function installConsoleCapture(logStore) {
    const originals = {};
    for (const [method, level] of Object.entries({ log: 'INFO', info: 'INFO', warn: 'WARN', error: 'ERROR', debug: 'DEBUG' })) {
        originals[method] = console[method];
        console[method] = (...args) => { logStore.add(level, args); originals[method].apply(console, args); };
    }
    return () => { for (const method of Object.keys(originals)) console[method] = originals[method]; };
}

module.exports = { createLogStore, installConsoleCapture };
