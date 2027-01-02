# 插件配置与辅助文件

插件需要的配置、Cookie 等辅助文件统一放在 `mod/config/` 下。建议使用插件名区分，例如 `sorani.json`、`sorani.cookies.txt` 或 `sorani/`。此目录只提交说明和 `*.example.json` 模板，其余文件由 Git 忽略，也不会作为插件加载或通过 Web 接口公开。

## 服务器浏览器登录

白鸟社、mgnacg、Sorani 和稀饭动漫均可在服务器的 Chromium 中登录，保存登录凭据后，插件可使用配置文件搜索、查询分集和解析播放地址。Linux 上默认由服务按站点启动独立的 Chromium 实例和临时桌面。`config.json` 里省略该站点的 `siteBrowsers` 条目即可使用本机模式。

本机需要支持沙箱的普通运行账号、有界面的 Chrome 或 Chromium，以及 `Xtigervnc`。Debian/Ubuntu 的桌面组件可用 `sudo apt install tigervnc-standalone-server` 安装。浏览器优先使用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定的可执行文件，其次是系统 Google Chrome，最后是通过 `pnpm exec playwright install chromium` 安装的浏览器。

在「站点凭据」选择站点并点「打开站点浏览器」。原站页面占满工具栏下方的空间，登录后点顶部的「验证并保存凭据」，即可将本次登录信息写入所选插件的配置文件。面板显示验证结果和已填写的字段名。点「关闭窗口」可暂时收起画面，下次打开可继续。桌面通过当前会话独享的 Unix 套接字和控制台的 WebSocket 显示。远程部署使用 HTTPS，并让反向代理转发 `/ws/site-browser/` 的 WebSocket 升级请求；本机可使用 `http://localhost`。

验证并写入配置成功后，服务会结束站点浏览器并收起浮层。验证或保存失败时，浮层显示原因，可在当前窗口重试。也可以点「结束会话」直接退出。待验证的浏览器会话在十分钟后由服务定时回收。

| 站点 | 自动获取的字段 | 确认登录的依据 |
| --- | --- | --- |
| 白鸟社 | 将适用于 `/api/auth` 的 `jms_session_v1` 存为 `cookie`，同时记录 `userAgent`。 | 浏览器带上 Cookie 请求 `/api/auth?action=me&platform=desktop`，响应包含成功标记和用户资料。 |
| mgnacg | 从站点 Axios 请求的 Bearer 头取 `accessToken`，从适用于续期接口的 HttpOnly Cookie 中按路径或名称筛选 `refreshCookie`，同时记录 `userAgent`。 | `/api/v1/auth/me` 返回账号 `id`。 |
| Sorani | 依次在 `localStorage` 和 `sessionStorage` 查找含访问令牌的 `sorani_auth_token`，读取 `accessToken`、`refreshToken` 和 `expireTime`，同时记录 `userAgent`。 | 使用访问令牌请求 `/sorani-cms/api/auth/profile`，检查返回的用户资料。 |
| 稀饭动漫 | 读取站点的 Supabase 登录 Cookie，遇到分片按序拼接并解码，将 `access_token`、`refresh_token`、`expires_at` 对应写入 `accessToken`、`refreshToken`、`expireTime`。 | 使用访问令牌请求 `/auth/v1/user`，检查返回的账号 `id`。 |

### 可选的外部浏览器服务

已有独立 Selenium 和 VNC 服务时，可在 `config.json` 的 `siteBrowsers.<插件名>` 下填写对应的 `driverPort` 和 `vncPort`。每个站点使用独立端口，服务通过本机回环地址连接。

## Sorani 登录配置

将 `sorani.example.json` 复制为同目录的 `sorani.json`，填写自己的登录凭据：

```json
{
    "accessToken": "浏览器登录后取得的 accessToken",
    "refreshToken": "浏览器登录后取得的 refreshToken",
    "expireTime": "",
    "cookie": "name=value; another=value",
    "userAgent": ""
}
```

- `accessToken`：Sorani 播放接口使用的 Bearer 令牌，可填写令牌本身或完整的 `Bearer ...` 值。目前站点的登录态主要通过此字段传递，只有 Cookie 通常不能完成认证。
- `refreshToken`：自动续期使用的刷新令牌，建议和 `accessToken` 一起从站点保存的登录信息中取得。留空时保持手动更新访问令牌的行为。
- `expireTime`：站点保存的访问令牌到期时间，建议原样复制。优先使用访问令牌 JWT 的 `exp`；其他令牌支持 Unix 秒、毫秒或日期字符串。Sorani 不带时区的日期按北京时间解析，不受服务器时区影响。
- `cookie`：可选的 Cookie 请求头，多个值用 `; ` 分隔。可以带 `Cookie:` 前缀。不要粘贴响应头 `Set-Cookie` 或整个浏览器导出文件。
- `userAgent`：可选，需要沿用浏览器请求头时填写；留空使用插件默认值。

取得 `accessToken`：在浏览器登录 Sorani 后，打开开发者工具的 Network（网络），找到 `api.sorani.cc` 的播放请求（路径包含 `/api/video/episode/` 和 `/play`），复制 Request Headers 中的 `Authorization` 值。需要 Cookie 时，同样复制该请求的 `Cookie` 值。

也可以在 Sorani 页面开发者工具的 Console（控制台）执行以下代码，读取站点保存的三项登录信息：

```js
(() => {
    const token = JSON.parse(localStorage.getItem('sorani_auth_token') || sessionStorage.getItem('sorani_auth_token') || '{}');
    return {
        accessToken: token.accessToken || '',
        refreshToken: token.refreshToken || '',
        expireTime: token.expireTime || ''
    };
})()
```

每次搜索、分集查询或下载解析开始时重新读取配置并检查到期时间。访问令牌剩余时间不超过 5 分钟、已经过期，或者无法判断到期时间时，会使用 `refreshToken` 自动续期。并发操作共用一次刷新请求，成功后将新的 `accessToken`、`refreshToken` 和 `expireTime` 原子写回配置，其余字段保留。

修改配置后下一次操作即可生效。配置文件不存在或没有凭据时使用匿名请求；JSON 格式错误会直接提示。没有 `refreshToken` 时仍需手动更新 `accessToken`。刷新令牌已过期或被拒绝时，需要重新登录并更新凭据。

遇到“请先登录”或 401 时，每次操作最多补刷一次并重试认证失败的请求。暂时性刷新失败会退避 30 秒；访问令牌仍有效时继续使用它，否则返回可读错误。

配置目录需要可写。保存失败时不会清空配置，已签发的新凭据会暂存在内存中，下一次操作先重试保存，避免再次使用可能已失效的旧刷新令牌。

凭据只用于 Sorani 站点及 API 请求，不会放入插件返回结果，也不会传给媒体 CDN。

直接调用插件时，也可以通过 `options.accessToken`、`options.cookie` 和 `options.userAgent` 覆盖文件中的对应字段；传空字符串可清空该字段。显式传入 `options.accessToken` 时以该值为准，跳过配置文件的自动续期。这些是插件函数参数，不是下载任务 HTTP API 的参数。

## 白鸟社登录配置

将 `bainiaoshe.example.json` 复制为同目录的 `bainiaoshe.json`，填写登录后的 `cookie`，`accessToken` 可以留空：

```json
{
    "accessToken": "",
    "cookie": "",
    "cookieExpiresAt": "",
    "userAgent": ""
}
```

当前网页版使用 Cookie 会话：登录请求带 `cookieOnly: true`，登录成功后会主动删除 `jms_auth_token`，所以 `localStorage.getItem('jms_auth_token')` 返回 `null` 是正常的。`jms_user_profile` 只是用户资料，不能用作登录凭据。`accessToken` 字段保留给实际持有有效 Bearer 令牌的情况，接受令牌本身或 `Bearer ...`。

取得完整 Cookie：在 `https://bainiaoshe.com/` 登录后打开开发者工具的 Network（网络），刷新页面，选中 `/api/auth?action=me...` 请求，复制 Request Headers（请求标头）中的 `Cookie` 整行值，填入配置的 `cookie`。也可以开始播放一集，从 `/api/media-source` 请求取得 Cookie。不要用 `document.cookie` 代替完整请求头，因为它读不到 HttpOnly Cookie；也不要只复制 `jms_uid_v1` 等单个状态标记。

`cookie` 支持请求头字符串，也支持直接填入 Cookie-Editor 导出的 JSON 数组。数组模式会按域名、路径和有效期筛选，只发送适用于 `bainiaoshe.com` API 的 Cookie。应从上述不带 `www` 的域名导出；其他域名的 Cookie 不会被发送。示例：

```json
{
    "accessToken": "",
    "cookie": [
        { "domain": "bainiaoshe.com", "name": "jms_session_v1", "value": "你的值", "path": "/", "session": true }
    ],
    "userAgent": ""
}
```

每次搜索、分集查询或下载解析前，插件重新读取配置；存在可用的 `jms_session_v1` 时，先调用 `/api/auth?action=me&platform=desktop` 检查会话。并发操作共用正在进行的检查。服务器在检查和业务请求中返回的 `Set-Cookie` 会合并回原有 Cookie，保留字符串或数组格式及其他配置字段。

`cookieExpiresAt` 由插件按服务器返回的 `Max-Age` 或 `Expires` 自动填写为日期字符串，无需手动设置；它记录 Cookie 的到期时间，不作为跳过会话检查的依据。数组模式同时更新每个 Cookie 的有效期、路径等属性，并处理服务器要求删除的 Cookie。配置写入使用原子替换，文件权限为仅当前用户可读写，配置目录需要可写。

检查遇到暂时性网络错误或 429、502、503、504 时，保留原 Cookie 尝试当前操作，并退避 30 秒；登录失效或 401 时提示重新登录。检查成功但新 Cookie 无法保存时，会先提示写入错误；新值保留在内存中，下次操作先重试保存。业务请求已成功时，Cookie 保存失败只记录提示，不会重发播放请求。

Cookie 续期取决于服务器返回的有效期，不能保证会话无限延期；会话被撤销或服务器不再接受时仍需重新登录。搜索和分集列表目前支持匿名访问，没有会话 Cookie 时跳过检查，原有 Bearer 令牌用法也保留。直接调用插件时，`options.cookie`、`options.accessToken` 可覆盖对应配置，空字符串可清空；显式传入凭据时，更新只用于本次操作，不写回配置文件。

播放接口要求登录；观看额度耗尽或请求受限会给出对应提示。播放请求可能消耗站点观看额度，插件不会自动重试该请求，也不会自动解锁额度。凭据只发给站点 API，不会附在媒体直链中。

## mgnacg 登录配置

首次配置时，在 Web 控制台打开「站点凭据 → mgnacg」，只需填写「续期 Cookie」。以下步骤适用于 Chrome 和 Edge。

1. 在 `https://mgnacg.com` 打开开发者工具（F12），切到「网络（Network）」后登录。若已登录且不确定 Cookie 名称，可以重新登录一次以记录登录请求。
2. 在网络面板筛选 `auth/login`，选择成功的 `POST /api/v1/auth/login`。打开「Cookies → Response Cookies」，记下登录时设置的续期 Cookie 的 **Name**。如果有多项，可结合 **Path** 判断其适用范围，例如路径 `/api/v1/auth` 覆盖续期接口 `/api/v1/auth/refresh`。
3. 切到「应用（Application）→ 存储（Storage）→ Cookies」，选择 `https://mgnacg.com`。按刚才的名称和路径找到对应条目，将 **Name** 和当前的 **Value** 拼成 `名称=值`，粘贴到控制台的「续期 Cookie」，点击「保存修改」。
4. 首次配置时将「访问令牌」留空，选择 mgnacg 搜索一次。成功后重新打开「站点凭据」，「访问令牌」会显示「已填写」。

**网络面板里没有 `auth/refresh` 时也可以按上述步骤填写。** 网页会在需要恢复会话或处理认证失败时请求续期。如果已经捕获到成功的 `POST /api/v1/auth/refresh`，也可以参考它的请求头 `Cookie` 确认发送了哪些键值；若该响应轮换了 Cookie，以「应用 → Cookies」里的当前值为准。

直接编辑文件时，将 `mgnacg.example.json` 复制为同目录的 `mgnacg.json`，把同样的 `名称=值` 填入 `refreshCookie`。插件会将取得的访问令牌写回该文件，配置目录需要可写。

插件只将 `refreshCookie` 发送到续期接口。已有访问令牌时先使用它；业务接口返回 HTTP 401 后，共享同一次续期请求的并发调用会使用新令牌各自重试一次。续期响应带有适用于该接口的 `Set-Cookie` 时，插件会合并到 `refreshCookie` 并与访问令牌一并保存。续期会话失效时，重新登录并更新 `refreshCookie`。

如需手动配置，可将播放 API 请求的 `Authorization` 值填入 `accessToken`（接受 `Bearer` 前缀）。`cookie` 用于普通 API 请求，`userAgent` 可按需填写浏览器的 `User-Agent`。

## 稀饭登录配置

将 `xifan.example.json` 复制为同目录下的 `xifan.json`。在浏览器打开稀饭动漫 Next 的开发者工具，进入「网络」面板后登录。选择发往 `api.xifanacg.com/auth/v1/token` 的成功请求，从响应 JSON 复制以下字段：

| 响应字段 | 配置字段 | 用途 |
| --- | --- | --- |
| `access_token` | `accessToken` | 搜索、分集、播放 API 的访问令牌 |
| `refresh_token` | `refreshToken` | 自动续期；仅填写此项也能在首次调用时取得访问令牌 |
| `expires_at` | `expireTime` | 可选，Unix 秒。插件优先读取访问令牌中的到期时间 |

访问令牌临近到期（5 分钟内）时，插件会在下次请求前续期。收到 HTTP 401 或播放接口的 `unauthenticated` 后，插件可续期并重试一次。续期返回的新令牌会写回本机的 `xifan.json`，配置目录需可写。只填写 `accessToken` 时，需要手动更新过期的令牌。

本机和 GitHub Actions 建议分别登录获取独立会话，以免一端续期后另一端继续使用旧的刷新令牌。Actions 只更新当次运行的文件；下次运行仍从 `XIFAN_CONFIG_JSON` 创建配置。

## GitHub Actions 配置

`.github/workflows/ffmpeg.yaml` 在启动服务前，从仓库的 Actions Secrets 生成配置文件。在仓库 **Settings → Secrets and variables → Actions → New repository secret** 中设置：

| Secret 名称 | 生成的文件 | 是否必填 |
|-------------|-------------|----------|
| `CONFIG_JSON` | `config.json` | 是，原有主配置 |
| `SORANI_CONFIG_JSON` | `mod/config/sorani.json` | 否，使用 Sorani 登录时填写 |
| `XIFAN_CONFIG_JSON` | `mod/config/xifan.json` | 否，使用稀饭登录时填写 |
| `MGNACG_CONFIG_JSON` | `mod/config/mgnacg.json` | 否，使用 mgnacg 登录时填写 |
| `BAINIAOSHE_CONFIG_JSON` | `mod/config/bainiaoshe.json` | 否，使用白鸟社登录时填写 |

每个 Secret 的值都是对应配置文件的完整 JSON 内容，不是单独的 Cookie 或 Token。例如 `BAINIAOSHE_CONFIG_JSON`：

```json
{
    "accessToken": "",
    "cookie": "jms_session_v1=你的实际Cookie值",
    "userAgent": ""
}
```

也可以把本地已验证成功的配置文件全文复制到对应 Secret，Cookie 数组格式同样支持。未设置的插件 Secret 会跳过；已设置但 JSON 格式错误时工作流会在启动前失败。写入文件仅允许当前用户读写，日志不会输出配置内容。

更新 Secret 后需要重新运行工作流，运行中的任务不会自动同步 GitHub Secrets。Cookie 或 Token 过期时，先更新对应 Secret，再启动新任务。

mgnacg 和 Sorani 令牌续期、白鸟社 Cookie 续期只回写当前运行环境的配置文件，不会同步更新 GitHub Secrets。凭据更新后，启动新的工作流应使用最新配置更新对应 Secret。
