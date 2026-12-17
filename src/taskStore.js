const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { DATA_DIR, OUT_DIR } = require('./config');

const copy = (value) => JSON.parse(JSON.stringify(value));
const terminal = (status) => ['completed', 'failed', 'cancelled', 'interrupted'].includes(status);

function createTaskStore() {
    const instanceId = crypto.randomUUID();
    const context = new AsyncLocalStorage();
    const file = path.join(DATA_DIR, 'tasks.json');
    fs.ensureDirSync(DATA_DIR);
    const records = new Map();
    if (fs.existsSync(file)) {
        const saved = fs.readJsonSync(file);
        if (!Array.isArray(saved)) throw new Error('任务记录文件格式无效');
        for (const record of saved) {
            if (!record?.taskId) continue;
            if (!terminal(record.status)) {
                record.status = 'interrupted';
                record.endedAt = Date.now();
                record.error = '服务重新启动，原任务已中断';
                for (const item of record.items || []) {
                    if (!terminal(item.status)) item.status = 'interrupted';
                }
            }
            records.set(record.taskId, record);
        }
    }
    let timer = null;
    let writeChain = Promise.resolve();
    let dirty = false;
    let seq = 0;
    let eventBytes = 0;
    const events = [];
    const listeners = new Set();

    function prune() {
        const removeRecord = (id) => {
            records.delete(id);
            if (/^[a-f0-9-]{36}$/.test(id)) fs.remove(path.join(OUT_DIR, 'artifacts', id))
                .catch((error) => process.stderr.write(`[Artifact retention] ${error.message}\n`));
        };
        const cutoff = Date.now() - 7 * 86400000;
        for (const [id, record] of records) {
            if (terminal(record.status) && record.endedAt < cutoff) removeRecord(id);
        }
        if (records.size > 1000) {
            for (const record of [...records.values()].sort((a, b) => a.createdAt - b.createdAt)) {
                if (records.size <= 1000) break;
                if (terminal(record.status)) removeRecord(record.taskId);
            }
        }
    }

    function scheduleSave() {
        dirty = true;
        if (timer) return;
        timer = setTimeout(() => {
            timer = null;
            flush().catch((error) => process.stderr.write(`[Task store] ${error.message}\n`));
        }, 250);
        timer.unref();
    }

    async function flush() {
        if (timer) { clearTimeout(timer); timer = null; }
        if (dirty) {
            dirty = false;
            prune();
            const data = JSON.stringify([...records.values()]);
            writeChain = writeChain.catch(() => {}).then(async () => {
                await fs.writeFile(file + '.tmp', data, { mode: 0o600 });
                await fs.rename(file + '.tmp', file);
            });
        }
        await writeChain;
    }

    function publish(topic, type, data, taskId = null) {
        const event = { instanceId, seq: ++seq, topic, type, taskId, at: Date.now(), data: copy(data) };
        const bytes = Buffer.byteLength(JSON.stringify(event));
        events.push({ event, bytes });
        eventBytes += bytes;
        const cutoff = Date.now() - 10 * 60000;
        while (events.length && (eventBytes > 8 * 1024 * 1024 || events.length > 5000 || events[0].event.at < cutoff)) {
            eventBytes -= events.shift().bytes;
        }
        for (const listener of listeners) listener(event);
        return event;
    }

    function view(record) {
        if (!record) return null;
        const data = copy(record);
        const now = record.endedAt || Date.now();
        data.elapsedMs = record.startedAt ? Math.max(0, now - record.startedAt) : 0;
        data.phaseElapsedMs = record.phaseStartedAt ? Math.max(0, now - record.phaseStartedAt) : 0;
        data.itemElapsedMs = record.itemStartedAt ? Math.max(0, now - record.itemStartedAt) : 0;
        if (data.download && record.phase !== 'download') data.download.bytesPerSecond = null;
        return data;
    }

    function create(metadata) {
        const now = Date.now();
        const record = {
            taskId: crypto.randomUUID(), code: metadata.code, requestKey: metadata.requestKey || null,
            requestHash: metadata.requestHash || null, createdAt: now, startedAt: null, endedAt: null,
            status: 'queued', phase: 'waiting', phaseStartedAt: now, itemStartedAt: null,
            title: metadata.items?.[0]?.input || '', message: '等待执行', outputs: [], error: null,
            batch: { index: 1, total: metadata.items?.length || 1 },
            items: (metadata.items || []).map((item) => ({ ...item, status: 'queued' })),
            download: null, processing: null
        };
        records.set(record.taskId, record);
        scheduleSave();
        publish('tasks', 'task.accepted', view(record), record.taskId);
        return record;
    }

    function update(record, patch, notify = true) {
        Object.assign(record, patch);
        scheduleSave();
        if (notify) publish('tasks', 'task.updated', view(record), record.taskId);
    }

    function replay(cursor, filter) {
        if (!cursor || cursor.instanceId !== instanceId || !Number.isSafeInteger(cursor.seq)
            || cursor.seq < (events[0]?.event.seq || seq + 1) - 1 || cursor.seq > seq) return null;
        const found = events.filter(({ event }) => event.seq > cursor.seq && filter(event)).map(({ event }) => event);
        return found.length <= 500 && Buffer.byteLength(JSON.stringify(found)) < 512 * 1024 ? found : null;
    }

    scheduleSave();
    return {
        instanceId, context, create, update, view, publish, replay, flush,
        cursor: () => ({ instanceId, seq }),
        get: (id) => records.get(id),
        findRequest: (key) => [...records.values()].find((record) => record.requestKey === key),
        list: () => [...records.values()].sort((a, b) => b.createdAt - a.createdAt).map(view),
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
    };
}

module.exports = { createTaskStore, terminal };
