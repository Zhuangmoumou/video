const net = require('node:net');
const { WebSocketServer, createWebSocketStream } = require('ws');

function createSiteBrowserViewer(auth, browsers) {
    const server = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
    function upgrade(req, socket, head, name) {
        let origin;
        try { origin = new URL(req.headers.origin); } catch { return socket.destroy(); }
        const owner = auth.getUiSession(req)?.id;
        const lease = browsers?.viewer(name, owner);
        if (!lease || origin.host !== req.headers.host || !['http:', 'https:'].includes(origin.protocol) ||
            server.clients.size >= 8) return socket.destroy();

        server.handleUpgrade(req, socket, head, ws => {
            const remote = lease.socketPath ? net.connect(lease.socketPath) : net.connect(lease.port, '127.0.0.1');
            const stream = createWebSocketStream(ws);
            function stop() {
                remote.destroy();
                ws.terminate();
            }
            const timer = setInterval(() => { if (!auth.getUiSession(req)) stop(); }, 2000);
            timer.unref();
            lease.signal.addEventListener('abort', stop, { once: true });
            remote.on('error', stop);
            remote.on('close', stop);
            stream.on('error', stop);
            ws.once('close', () => {
                remote.destroy();
                clearInterval(timer);
                lease.signal.removeEventListener('abort', stop);
            });
            remote.pipe(stream).pipe(remote);
        });
    }
    return {
        upgrade,
        close() {
            for (const ws of server.clients) ws.terminate();
            server.close();
        }
    };
}

module.exports = { createSiteBrowserViewer };
