const { createApp } = require('./src/createApp');
const { PORT } = require('./src/config');

const { app, taskManager, wsApi, logStore, restoreConsole, siteBrowsers } = createApp();
const server = app.listen(PORT, () => console.log(`=== 视频服务器启动于 ${PORT} ===`));
wsApi.attach(server);

server.requestTimeout = 0;

let shuttingDown = false;
async function shutdown(error = null) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (error) console.error('[Fatal]', error);
    const deadline = setTimeout(() => process.exit(error ? 1 : 0), 10000);
    deadline.unref();
    const closed = new Promise((resolve) => server.close(resolve));
    await wsApi.close();
    await taskManager.stopAndWait();
    await siteBrowsers.close();
    await taskManager.store.flush();
    await logStore.flush();
    await closed;
    restoreConsole();
    process.exit(error ? 1 : 0);
}

process.once('SIGTERM', () => shutdown());
process.once('SIGINT', () => shutdown());
process.once('unhandledRejection', shutdown);
process.once('uncaughtException', shutdown);
