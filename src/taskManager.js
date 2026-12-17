const { createTaskStore, terminal } = require('./taskStore');
const { PROGRESS_UPDATE_INTERVAL_MS } = require('./utils/progress');

function shortenText(value, max = 80) {
    const text = String(value || '');
    return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function createTaskManager(logStore, store = createTaskStore()) {
    const state = {
        isBusy: false,
        currentCode: null,
        currentTask: null,
        progressStr: null,
        queue: null,
        abortController: null,
        ffmpegCommand: null,
        browser: null,
        res: null,
        taskId: null,
        cleaning: false
    };
    let owner = null;
    let activePromise = null;
    let stoppingPromise = null;
    let lastRecord = store.list()[0] ? store.get(store.list()[0].taskId) : null;
    let lastProgressEvent = 0;
    let progressTimer = null;

    const lock = {
        tryAcquire(code) {
            if (owner || state.cleaning) return null;
            owner = { code, startedAt: Date.now(), abortController: new AbortController() };
            return owner;
        },
        release(token) { if (owner === token) owner = null; },
        getState: () => owner
    };

    function prepare(token, metadata) {
        if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
        lastProgressEvent = 0;
        token.record = store.create({ ...metadata, code: token.code });
        return token.record;
    }

    function summary() {
        const record = owner?.record;
        const compact = (value) => {
            const full = store.view(value);
            if (!full) return null;
            const { items, outputs, requestKey, requestHash, ...data } = full;
            data.itemCount = items.length;
            data.processedCount = items.filter((item) => terminal(item.status)).length;
            data.failedCount = items.filter((item) => item.status === 'failed').length;
            data.message = String(data.message || '').slice(0, 1024);
            return data;
        };
        const current = record && !terminal(record.status) ? compact(record) : null;
        return { status: state.cleaning ? 'cleaning' : current?.status === 'stopping' ? 'stopping'
            : owner || state.isBusy ? 'busy' : 'idle', task: current, lastTask: current ? null : compact(lastRecord),
            serverTime: Date.now() };
    }

    function publishSummary() { store.publish('server.summary', 'server.summary', summary()); }

    function notifyProgress(force = false) {
        if (!owner?.record) return;
        const now = Date.now();
        if (!force && now - lastProgressEvent < PROGRESS_UPDATE_INTERVAL_MS) {
            if (!progressTimer) {
                progressTimer = setTimeout(() => { progressTimer = null; notifyProgress(); },
                    PROGRESS_UPDATE_INTERVAL_MS - (now - lastProgressEvent));
                progressTimer.unref();
            }
            return;
        }
        if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
        lastProgressEvent = now;
        const data = store.view(owner.record);
        data.processedCount = data.items.filter((item) => terminal(item.status)).length;
        data.failedCount = data.items.filter((item) => item.status === 'failed').length;
        delete data.items; delete data.outputs;
        store.publish('tasks', 'task.updated', data, owner.record.taskId);
        publishSummary();
    }

    function beginItem(index, input, details = {}) {
        const record = owner?.record;
        if (!record) return;
        record.batch.index = index + 1;
        record.items[index] ||= { input };
        Object.assign(record.items[index], details, { input, status: 'running', startedAt: Date.now() });
        store.update(record, { itemStartedAt: Date.now(), title: input, phase: 'waiting',
            phaseStartedAt: Date.now(), download: null, processing: null, message: '等待执行' });
        publishSummary();
    }

    function setPhase(phase, message = '') {
        const record = owner?.record;
        if (!record) return;
        const changed = record.phase !== phase;
        const patch = { phase, message: message || record.message };
        if (changed) patch.phaseStartedAt = Date.now();
        store.update(record, patch, changed);
        if (changed) publishSummary();
    }

    function reportDownload(metrics) {
        const record = owner?.record;
        if (!record) return;
        store.update(record, { download: { ...record.download, ...metrics } }, false);
        notifyProgress();
    }

    function reportProcessing(metrics) {
        const record = owner?.record;
        if (!record) return;
        store.update(record, { processing: { ...record.processing, ...metrics } }, false);
        notifyProgress();
    }

    function noteMessage(message) {
        if (owner?.record && message) store.update(owner.record, { message }, false);
    }

    function setTitle(title) {
        if (owner?.record && title) store.update(owner.record, { title });
    }

    function finishItem(index, status, error = null) {
        const record = owner?.record;
        if (!record?.items[index]) return;
        Object.assign(record.items[index], { status, error, endedAt: Date.now() });
        store.update(record, {}, false);
        notifyProgress(true);
    }

    async function addOutput(output) {
        const record = owner?.record;
        if (!record) return;
        record.outputs.push(output);
        if (output.title) record.title = output.title;
        store.update(record, {}, false);
        await store.flush();
        store.publish('tasks', 'task.output', { taskId: record.taskId, ...output }, record.taskId);
        store.publish('files', 'file.created', output, record.taskId);
    }

    function lockStatus() {
        if (!owner) return null;
        const elapsedSec = Math.max(0, Math.floor((Date.now() - owner.startedAt) / 1000));
        return `视频任务锁: ${owner.code}，已持有 ${elapsedSec}s`;
    }

    function queueStatus() {
        const queue = state.queue;
        if (!queue || !Array.isArray(queue.items) || queue.items.length <= 1) return null;
        const current = Math.min(queue.currentIndex + 1, queue.items.length);
        const remaining = Math.max(queue.items.length - current, 0);
        return `队列: ${current}/${queue.items.length}，剩余 ${remaining}，当前: ${shortenText(queue.items[queue.currentIndex])}`;
    }

    async function releaseResources({ preserveAbort = false, abort = true } = {}) {
        const browser = state.browser;
        const controller = state.abortController;
        const ffmpegCommand = state.ffmpegCommand;
        state.browser = null;
        if (!preserveAbort) state.abortController = null;
        state.ffmpegCommand = null;
        if (abort && controller) { try { controller.abort(); } catch (_) {} }
        if (ffmpegCommand) {
            try { if (typeof ffmpegCommand.kill === 'function') ffmpegCommand.kill('SIGKILL'); } catch (_) {}
        }
        if (browser) { try { await browser.close(); } catch (_) {} }
        logStore.clearProgress();
        state.currentTask = null;
        state.progressStr = null;
    }

    async function reset() {
        if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
        await releaseResources();
        state.isBusy = false;
        state.currentCode = null;
        state.taskId = null;
        state.queue = null;
        const response = state.res;
        state.res = null;
        if (response && !response.writableEnded && !response.destroyed) response.end();
    }

    function launch(token, runner) {
        const record = token.record || prepare(token, { items: [{ input: String(token.code) }] });
        state.isBusy = true;
        state.currentCode = token.code;
        state.taskId = record.taskId;
        state.abortController = token.abortController;
        logStore.setActiveTask?.(record.taskId, true);
        store.update(record, { status: 'running', startedAt: Date.now() });
        publishSummary();
        let tracked;
        tracked = Promise.resolve()
            .then(() => store.context.run({ taskId: record.taskId, code: token.code }, runner))
            .catch((error) => {
                record.error = error?.message || String(error);
                throw error;
            })
            .finally(async () => {
                await reset();
                const status = token.stopRequested ? 'cancelled'
                    : record.error || record.items.some((item) => item.status === 'failed') ? 'failed' : 'completed';
                for (const item of record.items) {
                    if (!terminal(item.status)) item.status = status === 'cancelled' ? 'cancelled' : 'failed';
                }
                store.update(record, { status, endedAt: Date.now(),
                    error: record.error || record.items.find((item) => item.error)?.error || null }, false);
                lastRecord = record;
                try { await store.flush(); }
                finally {
                    lock.release(token);
                    if (activePromise === tracked) activePromise = null;
                    logStore.setActiveTask?.(record.taskId, false);
                }
                store.publish('tasks', `task.${status}`, store.view(record), record.taskId);
                publishSummary();
            });
        activePromise = tracked;
        return tracked;
    }

    async function stopAndWait() {
        if (stoppingPromise) return stoppingPromise;
        const running = activePromise;
        if (!running) return;
        if (owner) {
            owner.stopRequested = true;
            if (owner.record) store.update(owner.record, { status: 'stopping' });
        }
        state.isBusy = false;
        const response = state.res;
        state.res = null;
        if (response && !response.writableEnded && !response.destroyed) response.end();
        publishSummary();
        stoppingPromise = (async () => {
            await releaseResources({ preserveAbort: true });
            await running.catch(() => {});
        })();
        try { await stoppingPromise; } finally { stoppingPromise = null; }
    }

    async function withCleanup(clean) {
        if (state.cleaning) throw new Error('正在清理文件');
        state.cleaning = true;
        publishSummary();
        try { await stopAndWait(); return await clean(); }
        finally { state.cleaning = false; publishSummary(); }
    }

    return {
        state, store, lock, lockStatus, queueStatus, releaseResources, reset, launch, stopAndWait,
        prepare, summary, publishSummary, beginItem, setPhase, reportDownload, reportProcessing,
        noteMessage, setTitle, finishItem, addOutput, withCleanup,
        getActivePromise: () => activePromise,
        shortenText
    };
}

module.exports = { createTaskManager, shortenText };
