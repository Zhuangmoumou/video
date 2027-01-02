const express = require('express');
const { getOriginConfig, getDefaultNamingMode, OUT_DIR } = require('../config');

module.exports = function createUiRouter({ auth, taskManager, taskService, modLoader, logStore, catalogService }) {
    const router = express.Router();
    const { requireUiAuth } = auth;
    const { state } = taskManager;

    // These compatibility resources intentionally remain public.
    router.get('/mod', (req, res) => res.json(['none', ...modLoader.mods.keys()]));
    router.post('/api/ui/catalog', requireUiAuth, auth.requireSameOrigin);
    router.post(['/mod', '/api/ui/catalog'], async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const action = String(body.action || body.operation || 'search').trim().toLowerCase();
        const provider = String(body.mod ?? body.provider ?? body.source ?? body.engine ?? '').trim();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(new Error('搜索请求超时')), 120000);
        const onClose = () => {
            if (!res.writableEnded) controller.abort(new Error('客户端已断开'));
        };
        req.on('aborted', onClose);
        res.on('close', onClose);

        try {
            return res.json(await catalogService.execute(body, { signal: controller.signal }));
        } catch (error) {
            const status = controller.signal.aborted
                ? 504
                : error.status ||
                (/非法 mod 名称|未找到搜索插件/.test(error?.message || '')
                    ? 404
                    : /关键词|limit|编号|输入|URL/.test(error?.message || '')
                        ? 400
                        : 502);
            const clientDisconnected = controller.signal.reason?.message === '客户端已断开';
            if (status >= 500 && !clientDisconnected && !error.providerFailuresLogged) {
                const providerLabel = provider ? ` provider=${provider}` : '';
                console.error(`[Mod API] action=${action}${providerLabel} failed:`, error?.stack || error?.message || error);
            }
            if (res.destroyed || res.writableEnded) return;
            return res.status(status).json({ error: error?.message || String(error) });
        } finally {
            clearTimeout(timeout);
            req.removeListener('aborted', onClose);
            res.removeListener('close', onClose);
        }
    });
    router.get('/log', (req, res) => {
        const content = [
            '=== 系统状态 ===',
            `时间: ${new Date().toLocaleString()}`,
            `状态: ${state.isBusy ? '忙碌' : '空闲'}`,
            `任务: ${state.currentTask || '无'}`,
            `进度: ${state.progressStr || '无'}`,
            `锁: ${taskManager.lockStatus() || '无'}`,
            `队列: ${taskManager.queueStatus() || '无'}`,
            '\n=== 最近日志 ===',
            ...logStore.list()
        ].join('\n');
        res.type('text/plain; charset=utf-8').send(content);
    });
    router.get('/api/ui/bootstrap', requireUiAuth, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const uiState = taskService.buildUiState();
        const [origins, files, defaultNaming] = await Promise.all([
            getOriginConfig(),
            taskService.getDownloadEntries(),
            getDefaultNamingMode()
        ]);
        res.json({
            ...uiState,
            defaults: { ...uiState.defaults, naming: defaultNaming },
            searchMods: [...modLoader.searchMods.keys()],
            origins,
            files
        });
    });
    router.get('/config.json', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).type('text/plain; charset=utf-8').send('Not found');
    });
    router.get('/api/ui/state', requireUiAuth, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const uiState = taskService.buildUiState();
        const defaultNaming = await getDefaultNamingMode();
        res.json({
            ...uiState,
            defaults: { ...uiState.defaults, naming: defaultNaming }
        });
    });
    router.get('/api/ui/monitor', requireUiAuth, (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ summary: taskManager.summary(), records: logStore.snapshot() });
    });
    router.post('/api/ui/log/export', requireUiAuth, auth.requireSameOrigin, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(await logStore.exportLogs({ format: 'text' }, OUT_DIR));
    });
    router.get('/api/ui/log/history', requireUiAuth, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(await logStore.read({ before: req.query.before, direction: 'backward', limit: 100 }));
    });
    router.get('/api/ui/files', requireUiAuth, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(await taskService.getDownloadEntries());
    });
    router.post('/api/ui/log/clear', requireUiAuth, auth.requireSameOrigin, (req, res) => {
        logStore.clear();
        res.status(204).end();
    });
    return router;
};
