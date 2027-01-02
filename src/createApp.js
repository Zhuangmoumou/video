const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const {
    MOD_DIR, PUBLIC_DIR, OUT_DIR, API_DEFAULT_RESOLUTION, RESOLUTION_PRESETS,
    getCompressionProfile, getOriginConfig, getDefaultNamingMode, getUiNamingOptions
} = require('./config');
const { createLogStore, installConsoleCapture } = require('./logStore');
const { createModLoader } = require('./modLoader');
const { createAuthService } = require('./auth');
const { createTaskManager } = require('./taskManager');
const { createMediaResolver } = require('./mediaResolver');
const { createTaskService } = require('./taskService');
const { createTaskStore } = require('./taskStore');
const { createCatalogService } = require('./catalogService');
const { createWsApi } = require('./wsApi');
const { splitTaskUrls, splitTaskFiles, sanitizeModName } = require('./utils/validation');
const createAuthRouter = require('./routes/auth');
const createCredentialsRouter = require('./routes/credentials');
const { createSiteBrowsers } = require('./siteBrowser');
const createUiRouter = require('./routes/ui');
const createTaskRouter = require('./routes/tasks');
const createLegacyRouter = require('./routes/legacy');

function createApp() {
    const app = express();
    app.disable('x-powered-by');

    const store = createTaskStore();
    const logStore = createLogStore(85, store);
    const restoreConsole = installConsoleCapture(logStore);
    const modLoader = createModLoader();
    const auth = createAuthService();
    const taskManager = createTaskManager(logStore, store);
    const siteBrowsers = createSiteBrowsers();
    const mediaResolver = createMediaResolver({ serverState: taskManager.state, modLoader });
    const taskService = createTaskService({ taskManager, modLoader, logStore, mediaResolver });
    const catalogService = createCatalogService(modLoader);
    const wsApi = createWsApi({ auth, taskManager, taskService, catalogService, modLoader, logStore, siteBrowsers });

    const contentPolicy = "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; object-src 'none'; base-uri 'self'; form-action 'self'";
    app.use((req, res, next) => {
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        res.setHeader('Content-Security-Policy', contentPolicy + "; frame-ancestors 'none'");
        next();
    });
    app.use('/api/ui/credentials', createCredentialsRouter({
        auth, providers: modLoader.credentials, configDir: path.join(MOD_DIR, 'config'), siteBrowsers
    }));
    app.use(express.json({ limit: '256kb' }));
    app.use(express.text({ type: '*/*', limit: '256kb' }));
    app.use(express.urlencoded({ extended: true, limit: '256kb' }));

    app.get('/site-browser/:name', auth.requireUiAuth, (req, res) => {
        if (!siteBrowsers.viewer(req.params.name, req.auth.session.id)) return res.sendStatus(404);
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Content-Security-Policy', contentPolicy + "; frame-ancestors 'self'");
        auth.sendUiPage(res, 'site-browser.html');
    });
    const noVncRoot = path.resolve(path.dirname(require.resolve('@novnc/novnc')), '..');
    for (const dir of ['core', 'vendor']) {
        app.use('/ui/novnc/' + dir, auth.requireUiAuth, express.static(path.join(noVncRoot, dir)));
    }

    const publicAssets = new Set(['login.js', 'styles.css']);
    app.use('/ui', async (req, res, next) => {
        const base = path.basename(req.path || '');
        if (publicAssets.has(base)) return next();
        if (base.endsWith('.js')) return auth.requireUiAuth(req, res, next);
        next();
    }, express.static(PUBLIC_DIR));

    // Output files intentionally remain public for legacy clients and LAN use.
    app.use('/dl', express.static(OUT_DIR, {
        setHeaders(res) { res.setHeader('Cache-Control', 'private, no-store'); }
    }));

    app.use(createAuthRouter(auth));
    app.use(createUiRouter({ auth, taskManager, taskService, modLoader, logStore, catalogService }));
    app.get('/ws', (req, res) => res.status(426).type('text/plain').send('需要 WebSocket Upgrade'));

    app.use('/api', createTaskRouter({
        requireUiAuth: auth.requireUiAuth,
        requireSameOrigin: auth.requireSameOrigin,
        processTask: taskService.processTask,
        processTaskQueue: taskService.processTaskQueue,
        normalizeTaskItems: taskService.normalizeTaskItems,
        killAndReset: taskManager.stopAndWait,
        forceCleanFiles: taskService.forceCleanFiles,
        taskManager,
        serverState: taskManager.state,
        videoTaskLock: taskManager.lock,
        mods: modLoader.mods,
        logStore,
        splitTaskUrls,
        splitTaskFiles,
        sanitizeModName,
        getCompressionProfile,
        getQueueStatusLine: taskManager.queueStatus,
        getVideoTaskLockStatusLine: taskManager.lockStatus,
        getDownloadEntries: taskService.getDownloadEntries,
        shortenText: taskManager.shortenText,
        RESOLUTION_PRESETS,
        API_DEFAULT_RESOLUTION,
        OUT_DIR,
        fs,
        path
    }));

    app.use(createLegacyRouter({
        requireBearerAuth: auth.requireBearerAuth,
        taskManager,
        taskService,
        modLoader,
        logStore,
        splitTaskUrls,
        splitTaskFiles,
        sanitizeModName,
        getOriginConfig,
        getDefaultNamingMode,
        getUiNamingOptions,
        getCompressionProfile,
        RESOLUTION_PRESETS,
        API_DEFAULT_RESOLUTION,
        OUT_DIR,
        fs,
        path
    }));

    modLoader.load();
    return { app, taskManager, taskService, modLoader, logStore, restoreConsole, wsApi, siteBrowsers };
}

module.exports = { createApp };
