const { createTokenAuth, getAccessExpiry, parseExpireTime } = require('./tokenAuth');

function createSoraniAuth(options) {
    return createTokenAuth({
        ...options,
        provider: 'sorani',
        requestRefresh(refreshToken, userAgent) {
            return options.http.post(options.refreshUrl, undefined, {
                headers: { Authorization: 'Bearer ' + refreshToken, 'User-Agent': userAgent },
                maxRedirects: 0,
                proxy: options.getProxyConfig(),
            });
        },
        refreshRejected({ status, data }) {
            return [401, 403].includes(status) || [401, 403].includes(Number(data?.code)) ||
                options.isLoginRequired(data?.message || data?.msg);
        },
        decodeRefresh(payload) {
            const code = Number(payload?.code);
            return payload?.success === true || code === 200 || code === 0 ? payload?.data : null;
        },
    });
}

module.exports = { createSoraniAuth, getAccessExpiry, parseExpireTime };
