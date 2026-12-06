# 插件配置与辅助文件

插件需要的配置、Cookie 等辅助文件统一放在 `mod/config/` 下。建议使用插件名区分，例如 `sorani.json`、`sorani.cookies.txt` 或 `sorani/`。此目录只提交说明和 `*.example.json` 模板，其余文件由 Git 忽略，也不会作为插件加载或通过 Web 接口公开。

## Sorani 登录配置

将 `sorani.example.json` 复制为同目录的 `sorani.json`，填写自己的登录凭据：

```json
{
    "accessToken": "浏览器登录后取得的 accessToken",
    "cookie": "name=value; another=value",
    "userAgent": ""
}
```

- `accessToken`：Sorani 播放接口使用的 Bearer 令牌，可填写令牌本身或完整的 `Bearer ...` 值。目前站点的登录态主要通过此字段传递，只有 Cookie 通常不能完成认证。
- `cookie`：可选的 Cookie 请求头，多个值用 `; ` 分隔。可以带 `Cookie:` 前缀。不要粘贴响应头 `Set-Cookie` 或整个浏览器导出文件。
- `userAgent`：可选，需要沿用浏览器请求头时填写；留空使用插件默认值。

取得 `accessToken`：在浏览器登录 Sorani 后，打开开发者工具的 Network（网络），找到 `api.sorani.cc` 的播放请求（路径包含 `/api/video/episode/` 和 `/play`），复制 Request Headers 中的 `Authorization` 值。需要 Cookie 时，同样复制该请求的 `Cookie` 值。

也可以在 Sorani 页面开发者工具的 Console（控制台）执行以下代码，读取站点保存的访问令牌：

```js
JSON.parse(localStorage.getItem('sorani_auth_token') || sessionStorage.getItem('sorani_auth_token') || '{}').accessToken
```

插件在每次搜索、分集查询或下载解析开始时重新读取配置，修改配置后下一次操作即可生效。配置文件不存在或字段为空时使用匿名请求；JSON 格式错误会直接提示。令牌过期后需要重新登录站点并更新 `accessToken`，插件不会自动续期。

凭据只用于 Sorani 站点及 API 请求，不会放入插件返回结果，也不会传给媒体 CDN。遇到“请先登录”或 401 时会立即提示更新配置，不会反复重试登录请求。

直接调用插件时，也可以通过 `options.accessToken`、`options.cookie` 和 `options.userAgent` 覆盖文件中的对应字段；传空字符串可清空该字段。这些是插件函数参数，不是下载任务 HTTP API 的参数。

## 白鸟社登录配置

将 `bainiaoshe.example.json` 复制为同目录的 `bainiaoshe.json`，填写登录后的 `cookie`，`accessToken` 可以留空：

```json
{
    "accessToken": "",
    "cookie": "",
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
        { "domain": "bainiaoshe.com", "name": "你的登录Cookie名称", "value": "你的值", "path": "/", "session": true }
    ],
    "userAgent": ""
}
```

配置在每次操作时重新读取。搜索和分集列表目前支持匿名访问，播放接口要求登录；登录过期、观看额度耗尽或请求受限会给出对应提示。播放请求可能消耗站点观看额度，插件不会自动重试该请求，也不会自动解锁额度。凭据只发给站点 API，不会附在媒体直链中。

## GitHub Actions 配置

`.github/workflows/ffmpeg.yaml` 在启动服务前，从仓库的 Actions Secrets 生成配置文件。在仓库 **Settings → Secrets and variables → Actions → New repository secret** 中设置：

| Secret 名称 | 生成的文件 | 是否必填 |
|-------------|-------------|----------|
| `CONFIG_JSON` | `config.json` | 是，原有主配置 |
| `SORANI_CONFIG_JSON` | `mod/config/sorani.json` | 否，使用 Sorani 登录时填写 |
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
