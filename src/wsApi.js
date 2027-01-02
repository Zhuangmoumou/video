const { WebSocketServer, WebSocket } = require('ws');
const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const {
    OUT_DIR, readRuntimeConfig, getUiResolutionOptions, getOriginConfig,
    getUiNamingOptions, getDefaultNamingMode
} = require('./config');
const { terminal } = require('./taskStore');
const { PROGRESS_UPDATE_INTERVAL_MS } = require('./utils/progress');
const { createSiteBrowserViewer } = require('./siteBrowserViewer');
const LOG_BATCH_INTERVAL_MS = 1000;

function apiError(reason, message) { const error = new Error(message); error.reason = reason; return error; }

function createWsApi({ auth, taskManager, taskService, catalogService, modLoader, logStore, siteBrowsers }) {
    const store = taskManager.store;
    const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
    const peers = new Set();
    const viewer = createSiteBrowserViewer(auth, siteBrowsers);
    const sessions = new Map();
    let server = null;
    let closing = false;
    let pulsing = false;
    const digest = (config) => crypto.createHash('sha256').update(config.passwordHash || config.password || '').digest('hex');

    function send(peer, message) {
        if (peer.ws.readyState !== WebSocket.OPEN) return;
        const data = JSON.stringify(message);
        if (peer.ws.bufferedAmount + Buffer.byteLength(data) > 2 * 1024 * 1024) {
            peer.ws.close(1013, '客户端接收过慢，请重新同步');
            return;
        }
        peer.ws.send(data, (error) => { if (error) peer.ws.terminate(); });
    }
    const notify = (peer, method, params) => send(peer, { jsonrpc: '2.0', method, params });
    const authorized = (peer) => peer.session && sessions.get(peer.session.token) === peer.session && peer.session.expiresAt > Date.now();
    const matches = (peer, event) => peer.subscriptions.some((sub) => sub.topics.includes(event.topic)
        && (!['tasks', 'logs'].includes(event.topic) || !sub.taskIds.length || sub.taskIds.includes(event.taskId)));

    function taskMilestone(task = {}) {
        const items = task.items || [];
        return JSON.stringify([task.taskId, task.status, task.phase, task.title, task.batch?.index,
            task.processedCount ?? items.filter((item) => terminal(item.status)).length,
            task.failedCount ?? items.filter((item) => item.status === 'failed').length]);
    }

    function summaryMilestone(summary) {
        return JSON.stringify([summary.status, taskMilestone(summary.task || summary.lastTask || {})]);
    }

    function removePending(peer, seq) {
        const entry = peer.pending.get(seq);
        if (!entry) return;
        peer.pending.delete(seq); peer.pendingBytes -= entry.bytes;
        if (entry.key && peer.latest.get(entry.key) === seq) peer.latest.delete(entry.key);
    }

    function clearPending(peer) {
        if (peer.flushTimer) { clearTimeout(peer.flushTimer); peer.flushTimer = null; }
        peer.pending.clear(); peer.latest.clear(); peer.pendingBytes = 0;
    }

    function flushEvents(peer) {
        if (peer.syncing || !authorized(peer) || !peer.pending.size) return;
        if (Date.now() - peer.lastFlushAt < PROGRESS_UPDATE_INTERVAL_MS) { scheduleEvents(peer, true); return; }
        const pending = [...peer.pending.values()].sort((a, b) => a.event.seq - b.event.seq);
        const batch = [];
        let bytes = 0;
        for (const entry of pending) {
            if (batch.length && (batch.length >= 200 || bytes + entry.bytes > 256 * 1024)) break;
            batch.push(entry.event); bytes += entry.bytes;
            removePending(peer, entry.event.seq);
        }
        peer.lastFlushAt = Date.now();
        if (batch.length === 1) notify(peer, 'event', batch[0]);
        else notify(peer, 'events', { events: batch });
        if (peer.pending.size) scheduleEvents(peer, true);
    }

    function scheduleEvents(peer, priority) {
        if (peer.syncing || !authorized(peer)) return;
        const interval = priority ? PROGRESS_UPDATE_INTERVAL_MS : LOG_BATCH_INTERVAL_MS;
        const remaining = Math.max(0, interval - (Date.now() - peer.lastFlushAt));
        const flushAt = Date.now() + remaining;
        if (peer.flushTimer && peer.flushAt <= flushAt) return;
        if (peer.flushTimer) clearTimeout(peer.flushTimer);
        peer.flushAt = flushAt;
        peer.flushTimer = setTimeout(() => {
            peer.flushTimer = null;
            flushEvents(peer);
        }, remaining);
        peer.flushTimer.unref();
    }

    function emitEvent(peer, event) {
        if (!authorized(peer) || !matches(peer, event)) return;
        if (peer.syncing) {
            peer.buffer.push(event);
            if (peer.buffer.length > 1000) peer.ws.close(1013, '同步积压，请重连');
            return;
        }
        let routine = false, key;
        if (event.type === 'log.append') routine = true;
        else if (event.type === 'task.updated') {
            key = `tasks:${event.taskId}`;
            const milestone = taskMilestone(event.data);
            routine = peer.milestones.get(key) === milestone;
            peer.milestones.set(key, milestone);
        } else if (event.type === 'server.summary') {
            key = 'server.summary';
            const milestone = summaryMilestone(event.data);
            routine = peer.milestones.get(key) === milestone;
            peer.milestones.set(key, milestone);
        }
        const coalesceKey = routine ? key : null;
        if (coalesceKey) {
            removePending(peer, peer.latest.get(coalesceKey));
            peer.latest.set(coalesceKey, event.seq);
        }
        const bytes = Buffer.byteLength(JSON.stringify(event));
        peer.pending.set(event.seq, { event, bytes, key: coalesceKey }); peer.pendingBytes += bytes;
        if (peer.pending.size > 1000 || peer.pendingBytes > 512 * 1024) peer.ws.close(1013, '事件积压，请重新同步');
        else scheduleEvents(peer, !routine || Boolean(key) || event.data.level === 'ERROR');
    }
    const unsubscribe = store.subscribe((event) => { for (const peer of peers) emitEvent(peer, event); });

    async function authenticate(peer, method, params) {
        const config = await auth.getUiAuthConfig();
        if (!config.configured) throw apiError('AUTH_NOT_CONFIGURED', '服务端未配置访问密码');
        if (method === 'auth.login') {
            const attempt = auth.getLoginAttemptState(peer.request, config);
            if (attempt.blocked) throw Object.assign(apiError('AUTH_RATE_LIMITED', '尝试过多，请稍后再试'), { retryAfterMs: attempt.retryAfterMs });
            if (typeof params.password !== 'string' || !(await auth.verifyUiPassword(params.password, config))) {
                auth.recordFailedLogin(peer.request, config);
                throw apiError('AUTH_INVALID', '服务端密码无效');
            }
            auth.clearLoginAttempts(peer.request);
            const runtime = await readRuntimeConfig();
            const configuredTtl = Number(process.env.VIDEO_WS_SESSION_TTL_MS || runtime.ws?.sessionTtlMs || config.sessionTtlMs);
            const ttl = Number.isFinite(configuredTtl) ? Math.max(1000, Math.min(14 * 86400000, configuredTtl)) : config.sessionTtlMs;
            const session = { token: crypto.randomBytes(32).toString('base64url'), expiresAt: Date.now() + ttl, ttl, digest: digest(config) };
            sessions.set(session.token, session);
            peer.session = session;
        } else {
            const session = method === 'auth.resume' ? sessions.get(params.sessionToken) : peer.session;
            if (!session || sessions.get(session.token) !== session || session.expiresAt <= Date.now() || session.digest !== digest(config)) {
                throw apiError('AUTH_SESSION_EXPIRED', '临时会话已失效，请重新登录');
            }
            peer.session = session;
            if (method === 'auth.renew') session.expiresAt = Date.now() + session.ttl;
        }
        peer.expiredAt = null;
        peer.expiringFor = null;
        return { sessionToken: peer.session.token, expiresAt: peer.session.expiresAt, serverTime: Date.now(), instanceId: store.instanceId };
    }

    async function files() {
        const entries = await taskService.getDownloadEntries();
        const outputs = store.list().flatMap((record) => record.outputs.map((output) => ({ ...output, taskId: record.taskId })));
        return (await Promise.all(entries.map(async (entry) => {
            let aliasStat;
            try { aliasStat = await fs.stat(path.join(OUT_DIR, entry.name)); } catch (error) {
                if (error.code === 'ENOENT') return null;
                throw error;
            }
            if (aliasStat.size !== entry.bytes || aliasStat.mtime.toISOString() !== entry.modifiedAt) return null;
            for (const output of outputs) {
                if (output.name !== entry.name || output.bytes !== entry.bytes || output.modifiedAt !== entry.modifiedAt) continue;
                let artifactStat;
                try { artifactStat = await fs.stat(path.join(OUT_DIR, 'artifacts', output.taskId, output.fileId, output.name)); }
                catch (error) { if (error.code === 'ENOENT') continue; throw error; }
                // The current name is a hard link to its retained version. Metadata alone can collide.
                if (artifactStat.dev === aliasStat.dev && artifactStat.ino === aliasStat.ino) {
                    return { ...entry, fileId: output.fileId, href: output.href, taskId: output.taskId, resumable: true };
                }
            }
            return { ...entry, fileId: crypto.createHash('sha256').update(`${entry.name}\n${entry.bytes}\n${entry.modifiedAt}`).digest('hex'),
                taskId: null, resumable: false };
        }))).filter(Boolean);
    }

    async function snapshot(peer, params = {}) {
        const ids = params.taskIds || [];
        if (!Array.isArray(ids) || ids.length > 32 || ids.some((id) => typeof id !== 'string')) throw apiError('INVALID_PARAMS', '任务 ID 无效');
        const topics = params.topics || ['server.summary', 'tasks', 'logs', 'files'];
        if (!Array.isArray(topics)) throw apiError('INVALID_PARAMS', '订阅主题无效');
        const tasks = topics.includes('tasks') ? store.list() : [];
        const summary = taskManager.summary();
        const logPage = topics.includes('logs') ? await logStore.read({ direction: 'backward', limit: 100, taskIds: ids }) : null;
        return { summary, tasks: ids.length ? tasks.filter((task) => ids.includes(task.taskId)) : tasks.slice(0, 8),
            missingTaskIds: topics.includes('tasks') ? ids.filter((id) => !store.get(id)) : [],
            logs: logPage?.entries || [], logPage: logPage ? { hasMore: logPage.hasMore, truncated: logPage.truncated } : null,
            files: topics.includes('files') ? await files() : [] };
    }

    async function subscribe(peer, params, requestId) {
        if (peer.syncing) throw apiError('SERVER_BUSY', '上一订阅正在同步');
        const topics = params.topics || [];
        const taskIds = params.taskIds || [];
        if (!Array.isArray(topics) || topics.length > 4 || topics.some((topic) => !['server.summary', 'tasks', 'logs', 'files'].includes(topic))
            || !Array.isArray(taskIds) || taskIds.length > 32 || taskIds.some((id) => typeof id !== 'string')) {
            throw apiError('INVALID_PARAMS', '订阅主题或任务 ID 无效');
        }
        const key = typeof params.key === 'string' ? params.key.slice(0, 64) : 'main';
        if (peer.subscriptions.length >= 8 && !peer.subscriptions.some((value) => value.key === key)) throw apiError('INVALID_PARAMS', '订阅数量过多');
        peer.subscriptions = peer.subscriptions.filter((value) => value.key !== key);
        peer.subscriptions.push({ key, topics, taskIds });
        peer.syncing = true;
        peer.syncRequestId = String(requestId);
        peer.buffer = [];
        if (peer.flushTimer) { clearTimeout(peer.flushTimer); peer.flushTimer = null; }
        const cursor = store.cursor();
        const queued = [...peer.pending.values()].map((entry) => entry.event).filter((event) => matches(peer, event));
        // Register before taking the snapshot; changes during file I/O are buffered.
        const pending = snapshot(peer, { taskIds, topics });
        const replay = store.replay(params.cursor, (event) => matches(peer, event));
        const result = { subscriptionId: key, mode: replay === null ? 'snapshot' : 'replay', cursor,
            events: replay || queued, snapshot: await pending };
        clearPending(peer);
        if (topics.includes('server.summary')) peer.milestones.set('server.summary', summaryMilestone(result.snapshot.summary));
        for (const task of result.snapshot.tasks) peer.milestones.set(`tasks:${task.taskId}`, taskMilestone(task));
        peer.syncCursor = cursor.seq;
        return result;
    }

    async function dispatch(peer, method, params, requestId, signal) {
        if (['auth.login', 'auth.resume', 'auth.renew'].includes(method)) return authenticate(peer, method, params);
        if (!authorized(peer)) throw apiError('AUTH_REQUIRED', '需要重新鉴权');
        if (method === 'auth.logout') {
            sessions.delete(peer.session.token);
            setImmediate(() => peer.ws.close(1000, '已注销'));
            return { loggedOut: true };
        }
        if (method === 'system.ping') return { serverTime: Date.now() };
        if (method === 'system.describe') return {
            mods: [...modLoader.mods.keys()],
            searchMods: [...modLoader.searchMods.keys()],
            resolutions: getUiResolutionOptions(),
            namingModes: getUiNamingOptions(),
            origins: await getOriginConfig(),
            defaults: { resolution: 'api-default', naming: await getDefaultNamingMode() }
        };
        if (method === 'system.snapshot') return snapshot(peer, params);
        if (method === 'mod.list') return ['none', ...modLoader.mods.keys()];
        if (method === 'mod.search' || method === 'mod.episodes') return catalogService.execute(
            { ...params, action: method.slice(4) }, { signal });
        if (method === 'task.submit' || method === 'task.submitBatch') return taskService.submitTask(params);
        if (method === 'task.get') {
            if (!params.taskId && (typeof params.requestKey !== 'string' || !params.requestKey)) throw apiError('INVALID_PARAMS', '缺少任务 ID 或提交键');
            const record = params.taskId ? store.get(params.taskId) : store.findRequest(params.requestKey);
            if (!record) throw apiError('TASK_NOT_FOUND', '原任务记录已不存在');
            return store.view(record);
        }
        if (method === 'task.list') return store.list().slice(Math.max(0, Number(params.offset) || 0),
            Math.max(0, Number(params.offset) || 0) + Math.max(1, Math.min(100, Number(params.limit) || 20)));
        if (method === 'task.cancel' || method === 'batch.cancel') {
            const record = store.get(params.taskId || params.batchId);
            if (!record) throw apiError('TASK_NOT_FOUND', '任务记录已不存在');
            if (!terminal(record.status)) {
                if (taskManager.state.taskId !== record.taskId) throw apiError('TASK_NOT_ACTIVE', '指定任务未在执行');
                await taskManager.stopAndWait();
            }
            return store.view(record);
        }
        if (method === 'task.stop') { await taskManager.stopAndWait(); return taskManager.summary(); }
        if (method === 'events.subscribe') return subscribe(peer, params, requestId);
        if (method === 'events.unsubscribe') {
            peer.subscriptions = peer.subscriptions.filter((value) => value.key !== (params.subscriptionId || 'main'));
            for (const [seq, entry] of peer.pending) if (!matches(peer, entry.event)) removePending(peer, seq);
            return { unsubscribed: true };
        }
        if (method === 'files.list') return files();
        if (method === 'files.stat' || method === 'files.delete') {
            const aliases = await files();
            const alias = aliases.find((value) => params.fileId ? value.fileId === params.fileId : value.name === params.name);
            let entry = alias;
            let output;
            let artifact;
            if (params.fileId || alias) {
                for (const record of store.list()) {
                    output = record.outputs.find((value) => value.fileId === (params.fileId || alias.fileId));
                    if (output) { artifact = path.join(OUT_DIR, 'artifacts', record.taskId, output.fileId); break; }
                }
                if (output && await fs.pathExists(path.join(artifact, output.name))) entry = { ...output, resumable: true };
            }
            if (!entry) throw apiError('FILE_NOT_FOUND', '文件已不存在或已被替换');
            if (method === 'files.stat') return entry;
            if (taskManager.lock.getState() || taskManager.state.cleaning) throw apiError('SERVER_BUSY', '任务期间无法删除文件');
            let aliasDeleted = false;
            await taskManager.withCleanup(async () => {
                const currentAlias = (await files()).find((value) => value.fileId === entry.fileId);
                if (currentAlias) { await fs.remove(path.join(OUT_DIR, currentAlias.name)); aliasDeleted = true; }
                if (artifact) await fs.remove(artifact);
                store.publish('files', 'file.deleted', { name: entry.name, fileId: entry.fileId, aliasDeleted });
            });
            return { deleted: entry.name, fileId: entry.fileId, aliasDeleted };
        }
        if (method === 'files.clean') {
            if (taskManager.lock.getState() && !params.stopRunning) throw apiError('SERVER_BUSY', '请明确是否停止正在执行的任务');
            const deleted = await taskManager.withCleanup(taskService.forceCleanFiles);
            return { deleted };
        }
        if (method === 'logs.tail') return logStore.read({ ...params, direction: 'backward' });
        if (method === 'logs.read') return logStore.read(params);
        if (method === 'logs.export') return logStore.exportLogs(params, OUT_DIR);
        if (method === 'logs.clear') { logStore.clear(); return { cleared: true }; }
        if (method === 'request.cancel') { peer.requests.get(String(params.requestId))?.abort(); return { cancelled: true }; }
        throw apiError('METHOD_NOT_FOUND', '未知方法');
    }

    wss.on('connection', (ws, request) => {
        const peer = { ws, request, session: null, subscriptions: [], requests: new Map(), buffer: [],
            pending: new Map(), latest: new Map(), milestones: new Map(), pendingBytes: 0, flushTimer: null, flushAt: 0, lastFlushAt: 0,
            syncing: false, createdAt: Date.now(), expiredAt: null, alive: true, lastPing: Date.now() };
        peers.add(peer);
        notify(peer, 'hello', { instanceId: store.instanceId, serverTime: Date.now() });
        ws.on('pong', () => { peer.alive = true; });
        ws.on('error', () => {});
        ws.on('close', () => {
            peers.delete(peer);
            clearPending(peer);
            for (const controller of peer.requests.values()) controller.abort();
            peer.requests.clear(); peer.buffer = []; peer.milestones.clear();
        });
        ws.on('message', async (data, binary) => {
            let message;
            let id = null;
            let controller;
            try {
                if (binary) throw apiError('INVALID_PARAMS', '仅接受 JSON 文本消息');
                message = JSON.parse(data.toString());
                id = message?.id ?? null;
                if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string'
                    || !['string', 'number'].includes(typeof id) || (message.params != null && (typeof message.params !== 'object' || Array.isArray(message.params)))) {
                    throw apiError('INVALID_PARAMS', '请求格式无效');
                }
                if (peer.requests.has(String(id))) throw apiError('INVALID_PARAMS', '请求 ID 正在使用');
                if (peer.requests.size >= 32) throw apiError('SERVER_BUSY', '未完成请求过多');
                controller = new AbortController();
                peer.requests.set(String(id), controller);
                const timeout = setTimeout(() => controller.abort(), 120000);
                let result;
                try { result = await dispatch(peer, message.method, message.params || {}, id, controller.signal); }
                finally { clearTimeout(timeout); }
                if (!message.method.startsWith('auth.') && !authorized(peer)) throw apiError('AUTH_REQUIRED', '请求期间会话到期，请重新同步');
                send(peer, { jsonrpc: '2.0', id, result });
            } catch (error) {
                send(peer, { jsonrpc: '2.0', id, error: { code: error instanceof SyntaxError ? -32700
                    : error.reason === 'METHOD_NOT_FOUND' ? -32601 : error.reason === 'INVALID_PARAMS' ? -32602 : -32000,
                    message: error.message || String(error), data: { reason: error.reason || 'REQUEST_FAILED', retryAfterMs: error.retryAfterMs || 0 } } });
            } finally {
                if (controller && peer.requests.get(String(id)) === controller) peer.requests.delete(String(id));
                if (message?.method === 'events.subscribe' && peer.syncing && peer.syncRequestId === String(id)) {
                    peer.syncing = false;
                    peer.syncRequestId = null;
                    const pending = peer.buffer; peer.buffer = [];
                    for (const event of pending) if (event.seq > (peer.syncCursor || 0)) emitEvent(peer, event);
                    if (peer.pending.size) scheduleEvents(peer, true);
                }
            }
        });
    });

    async function pulse() {
        if (pulsing || closing) return;
        pulsing = true;
        try {
            const config = await auth.getUiAuthConfig();
            const now = Date.now();
            const credential = digest(config);
            for (const peer of peers) {
                if (peer.session && peer.session.digest !== credential) peer.session.expiresAt = 0;
                if (authorized(peer)) {
                    const lead = Math.min(60000, peer.session.ttl / 5);
                    if (peer.session.expiresAt - now <= lead && peer.expiringFor !== peer.session.expiresAt) {
                        peer.expiringFor = peer.session.expiresAt;
                        notify(peer, 'auth.expiring', { expiresAt: peer.session.expiresAt, serverTime: now });
                    }
                } else if (peer.session) {
                    if (!peer.expiredAt) { peer.expiredAt = now; notify(peer, 'auth.required', { reason: 'AUTH_SESSION_EXPIRED' }); }
                    if (now - peer.expiredAt >= 30000) peer.ws.close(4401, '会话到期');
                } else if (now - peer.createdAt >= 10000) peer.ws.close(4401, '鉴权超时');
                if (now - peer.lastPing >= 25000) {
                    if (!peer.alive) { peer.ws.terminate(); continue; }
                    peer.alive = false; peer.lastPing = now; peer.ws.ping();
                }
            }
            for (const [token, session] of sessions) if (session.expiresAt + 60000 < now) sessions.delete(token);
            if (taskManager.summary().status !== 'idle') taskManager.publishSummary();
        } finally { pulsing = false; }
    }
    const timer = setInterval(() => pulse().catch((error) => console.error('[WS pulse]', error.message)), 1000);
    timer.unref();

    function upgrade(request, socket, head) {
        let pathname;
        try { pathname = new URL(request.url, 'http://localhost').pathname; } catch (_) { socket.destroy(); return; }
        const match = /^\/ws\/site-browser\/([a-zA-Z0-9_-]+)$/.exec(pathname);
        if (match && !closing) return viewer.upgrade(request, socket, head, match[1]);
        if (pathname !== '/ws' || closing || peers.size >= 64) { socket.destroy(); return; }
        if (request.headers.origin) {
            try {
                if (new URL(request.headers.origin).host !== request.headers.host) { socket.destroy(); return; }
            } catch (_) { socket.destroy(); return; }
        }
        wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
    }

    return {
        attach(httpServer) { server = httpServer; server.on('upgrade', upgrade); },
        async close() {
            closing = true; clearInterval(timer); unsubscribe(); server?.removeListener('upgrade', upgrade);
            viewer.close();
            for (const peer of peers) peer.ws.close(1001, '服务正在退出');
            await new Promise((resolve) => {
                const deadline = setTimeout(() => { for (const peer of peers) peer.ws.terminate(); resolve(); }, 1000);
                wss.close(() => { clearTimeout(deadline); resolve(); });
            });
        }
    };
}

module.exports = { createWsApi };
