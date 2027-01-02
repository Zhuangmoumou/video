import RFB from '/ui/novnc/core/rfb.js';

const status = document.getElementById('desktop-status');
const form = document.getElementById('desktop-auth');
const name = location.pathname.split('/').pop();
if (!window.isSecureContext) {
    status.textContent = '请通过 HTTPS 或本机回环地址打开控制台，以使用远程桌面';
} else {
    const url = new URL('/ws/site-browser/' + name, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const screen = document.getElementById('desktop-screen');
    const desktop = new RFB(screen, url.href);
    desktop.scaleViewport = true;
    desktop.resizeSession = true;
    const editor = document.getElementById('touch-editor');
    const keyboardButton = document.getElementById('open-keyboard');
    const touch = navigator.maxTouchPoints > 0;
    let regions = [], regionTimer, connected = false;
    const lifetime = new AbortController();
    async function readRegions() {
        if (!connected) return;
        try {
            const res = await fetch('/api/ui/credentials/' + encodeURIComponent(name) + '/browser/keyboard', {
                method: 'POST', cache: 'no-store', signal: lifetime.signal
            });
            regions = res.ok ? await res.json() : [];
        } catch { regions = []; }
        if (connected) regionTimer = setTimeout(readRegions, 450);
    }

    // Focus synchronously within the native touchend handled by noVNC. iOS
    // drops keyboard activation if we wait for a round trip after the tap.
    function openKeyboard(region = {}) {
        editor.type = region.password ? 'password' : 'text';
        editor.inputMode = region.mode || 'text';
        editor.focus({ preventScroll: true });
    }
    screen.addEventListener('gesturestart', event => {
        if (!touch || event.detail?.type !== 'onetap') return;
        const canvas = event.target;
        if (canvas.tagName !== 'CANVAS') return;
        const rect = canvas.getBoundingClientRect();
        const x = (event.detail.clientX - rect.left) * canvas.width / rect.width;
        const y = (event.detail.clientY - rect.top) * canvas.height / rect.height;
        const region = regions.find(({box}) => x >= box[0] && x < box[2] && y >= box[1] && y < box[3]);
        if (region) openKeyboard(region);
        else editor.blur();
    }, true);
    keyboardButton.addEventListener('click', () => openKeyboard());

    // A sentinel lets Android keyboards delete even after the previous commit
    // has been forwarded. Never retain a copy of the remote field's contents.
    const sentinel = '\u200b';
    let composing = false;
    let pendingInput = Promise.resolve();
    function sendInput(write) {
        pendingInput = pendingInput.then(async () => {
            if (connected) await write();
        }).catch(() => {
            if (!connected) return;
            status.hidden = false;
            status.textContent = '输入未送达，请检查连接后重试。';
        });
    }
    const viewerId = new URLSearchParams(location.search).get('view');
    function sendText(value) {
        sendInput(async () => {
            const chars = Array.from(value);
            for (let i = 0; i < chars.length; i += 1024) {
                const res = await fetch('/api/ui/credentials/' + encodeURIComponent(name) + '/browser/text', {
                    method: 'POST', signal: lifetime.signal, headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ viewerId, text: chars.slice(i, i + 1024).join('') })
                });
                if (!res.ok) throw new Error('input');
            }
        });
    }
    function key(symbol, code) { sendInput(() => desktop.sendKey(symbol, code)); }
    function resetEditor() { editor.value = sentinel; editor.setSelectionRange(1, 1); }
    function commit() {
        const value = editor.value;
        if (value === sentinel) return;
        if (!value) key(0xff08, 'Backspace');
        const text = value.startsWith(sentinel) ? value.slice(1) : value;
        if (text) sendText(text);
        resetEditor();
    }
    editor.addEventListener('focus', resetEditor);
    editor.addEventListener('blur', () => { composing = false; editor.value = ''; });
    editor.addEventListener('compositionstart', () => { composing = true; });
    editor.addEventListener('compositionend', () => { composing = false; commit(); });
    editor.addEventListener('input', e => { if (!composing && !e.isComposing) commit(); });
    editor.addEventListener('keydown', e => {
        if (composing || e.isComposing || e.keyCode === 229) return;
        const keys = { Enter: 0xff0d, Backspace: 0xff08, Delete: 0xffff, Tab: 0xff09,
            ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54 };
        if (keys[e.key]) { e.preventDefault(); key(keys[e.key], e.code); }
    });
    editor.addEventListener('beforeinput', e => {
        if (composing || !e.cancelable) return;
        const keys = {deleteContentBackward: 0xff08, deleteContentForward: 0xffff, insertLineBreak: 0xff0d};
        if (keys[e.inputType]) { e.preventDefault(); key(keys[e.inputType], null); }
    });
    let resizeTimer;
    const sizeObserver = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            fetch('/api/ui/credentials/' + encodeURIComponent(name) + '/browser/resize', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ width: screen.clientWidth, height: screen.clientHeight })
            }).catch(() => {});
        }, 350);
    });
    desktop.addEventListener('credentialsrequired', () => {
        form.hidden = false;
        form.elements.password.focus();
        status.textContent = '请输入部署浏览器服务时设置的桌面密码';
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        desktop.sendCredentials({ password: form.elements.password.value });
        form.reset();
        form.hidden = true;
    });
    desktop.addEventListener('connect', () => {
        connected = true;
        if (touch) { keyboardButton.hidden = false; readRegions(); }
        status.hidden = true;
        sizeObserver.observe(screen);
    });
    desktop.addEventListener('disconnect', () => {
        connected = false;
        lifetime.abort();
        clearTimeout(regionTimer);
        keyboardButton.hidden = true;
        editor.blur();
        sizeObserver.disconnect();
        clearTimeout(resizeTimer);
        status.hidden = false;
        form.hidden = true;
        form.reset();
        status.textContent = '远程桌面已断开，可点上方的「重新连接」。';
    });
    window.addEventListener('pagehide', () => desktop.disconnect(), { once: true });
}
