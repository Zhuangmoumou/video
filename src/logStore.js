function formatArg(arg) {
    if (typeof arg !== 'object' || arg === null) return String(arg);
    try { return JSON.stringify(arg); } catch (_) { return String(arg); }
}

const fs = require('fs-extra');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const { DATA_DIR } = require('./config');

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
        await chain;
        if (failure) throw failure;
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

    const add = (type, args) => {
        const message = args.map(formatArg).join(' ');
        const isProgress = message.includes('[进程]');
        const cleanMessage = message.replace('[进程] ', '');
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const time = `${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
        const line = `[${time}] [${type}] ${isProgress ? '⏳进度: ' : ''}${cleanMessage}`;
        if (isProgress && entries.at(-1)?.includes('⏳进度:')) entries[entries.length - 1] = line;
        else entries.push(line);
        while (entries.length > limit) entries.shift();
        const context = taskStore?.context.getStore() || {};
        const record = { id: `${prefix}:${++ordinal}`, time: now.toISOString(), level: type,
            taskId: context.taskId || null, code: context.code || null, message, raw: line };
        const data = JSON.stringify(record) + '\n';
        const bytes = Buffer.byteLength(data);
        if (offset && offset + bytes > 10 * 1024 * 1024) {
            segment++; offset = 0;
            prune().catch((error) => process.stderr.write(`[Log retention] ${error.message}\n`));
        }
        const file = fileName();
        record.startCursor = cursor(file, offset);
        offset += bytes;
        record.cursor = cursor(file, offset);
        chain = chain.then(() => fs.appendFile(path.join(directory, file), data, { mode: 0o600 })).catch((error) => {
            if (!failure) process.stderr.write(`[Log store] ${error.message}\n`);
            failure = error;
        });
        records.push(record);
        while (records.length > 256) records.shift();
        taskStore?.publish('logs', 'log.append', record, record.taskId);
    };

    async function readPage(options = {}) {
        if (options.taskIds != null && (!Array.isArray(options.taskIds) || options.taskIds.length > 32
            || options.taskIds.some((id) => typeof id !== 'string'))) throw new Error('任务 ID 无效');
        const taskIds = new Set(options.taskIds || []);
        const matches = (record) => (!options.taskId || record.taskId === options.taskId)
            && (!taskIds.size || taskIds.has(record.taskId)) && (!options.level || record.level === options.level);
        await flush();
        const files = (await fs.readdir(directory)).filter((file) => /^[a-zA-Z0-9-]+\.jsonl$/.test(file)).sort();
        const after = decode(options.after);
        const before = decode(options.before);
        const until = decode(options.until) || { file: fileName(), offset };
        const requested = [after, before, decode(options.until)].filter(Boolean);
        const truncated = requested.some((position) => !files.includes(position.file));
        const count = Math.max(1, Math.min(500, Number(options.limit) || 100));
        const maxBytes = Math.max(4096, Math.min(256 * 1024, Number(options.maxBytes) || 128 * 1024));
        const backward = options.direction === 'backward' || Boolean(before);
        const found = [];
        let foundBytes = 0;
        let more = false;
        let lastScanned = null;
        if (backward) {
            for (const file of [...files].reverse()) {
                if (file > until.file || before && file > before.file) continue;
                if (after && file < after.file) break;
                const stat = await fs.stat(path.join(directory, file));
                const start = after?.file === file ? Math.min(after.offset, stat.size) : 0;
                let end = file === until.file ? Math.min(stat.size, until.offset) : stat.size;
                if (before?.file === file) end = Math.min(end, before.offset);
                if (end <= start) continue;
                for await (const line of reverseLines(path.join(directory, file), start, end)) {
                    let record;
                    try { record = JSON.parse(line.line); } catch (_) { continue; }
                    if (!matches(record)) continue;
                    record.startCursor = cursor(file, line.start); record.cursor = cursor(file, line.end);
                    const bytes = Buffer.byteLength(JSON.stringify(record));
                    if (found.length && (found.length >= count || foundBytes + bytes > maxBytes)) { more = true; break; }
                    found.push({ record, bytes }); foundBytes += bytes;
                }
                if (more) break;
            }
            found.reverse();
            return { entries: found.map(({ record }) => record), hasMore: more, truncated,
                nextCursor: found[0]?.record.startCursor || null, endCursor: cursor(until.file, until.offset) };
        }
        for (const file of files) {
            if (after && file < after.file) continue;
            if (file > until.file || (before && file > before.file)) break;
            const stat = await fs.stat(path.join(directory, file));
            const start = after?.file === file ? Math.min(after.offset, stat.size) : 0;
            let end = stat.size;
            if (file === until.file) end = Math.min(end, until.offset);
            if (before?.file === file) end = Math.min(end, before.offset);
            if (end <= start) continue;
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
                    if (!matches(record)) continue;
                    record.startCursor = cursor(file, lineStart);
                    record.cursor = lastScanned;
                    const bytes = Buffer.byteLength(JSON.stringify(record));
                    if (found.length && (found.length >= count || foundBytes + bytes > maxBytes)) { more = true; break; }
                    found.push({ record, bytes }); foundBytes += bytes;
                }
            } finally { lines.close(); stream.destroy(); }
            if (!backward && more) break;
        }
        return { entries: found.map(({ record }) => record), hasMore: more, truncated,
            nextCursor: backward ? found[0]?.record.startCursor || null : found.at(-1)?.record.cursor || lastScanned,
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
        await flush();
        const end = cursor(fileName(), offset);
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
            else { activeTasks.delete(id); prune().catch((error) => process.stderr.write(`[Log retention] ${error.message}\n`)); }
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
