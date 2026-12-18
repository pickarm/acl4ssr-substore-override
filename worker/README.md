# GitHub 登录与极速规则分发后端

此 Worker 仅处理 Rule Desk 的 GitHub App 用户授权、持久会话自动续期，以及个人规则的极速无缓存分发。前端继续由 GitHub Pages 托管。代码不存密码、不记授权码或令牌日志、不需要数据库或 GitHub App 私钥。

部署前：在 Cloudflare 创建名为 `pickarm-rule-desk-auth` 的 Module Worker，使用 `worker.mjs`。记录 Worker 的实际公网地址。

在自己的 GitHub 账号下创建 GitHub App：

- Homepage URL：`https://pickarm.github.io/acl4ssr-substore-override/`
- Callback URL：`https://<实际 Worker 域名>/callback`
- Webhook：关闭 Active。
- Repository permissions：Contents Read and write；Metadata Read-only。
- 不需要其他权限或私钥。保持用户令牌过期设置，安装范围只选规则仓库。
- 安装 App 到 `pickarm/acl4ssr-substore-override`。

Cloudflare Worker 变量：`GITHUB_CLIENT_ID`、`GITHUB_APP_ID`。加密 Secret：`GITHUB_CLIENT_SECRET`。不要将 Secret 放进仓库、前端或聊天。

## 提供的接口

- `GET /health`：返回配置状态与功能标识（`{"service":"rule-desk-github-login","configured":true,"refresh":true,"rulesProxy":true}`）。
- `GET /start` 与 `GET /callback`：执行 PKCE 与加密 `state` 授权，校验 GitHub 数字用户 ID、应用安装 ID、Contents 写权限和指定仓库 ID，最后用服务端密钥加密 `refresh_token` 为不透明 `session` 密文（使用与 OAuth `state` 独立的派生密钥目的前缀），通过 `postMessage` 发回固定的 GitHub Pages Origin（前端核对来源窗口、来源 Origin 和一次性 `nonce`）。HTML 中绝不包含明文 `refresh_token`。
- `OPTIONS /refresh` 与 `POST /refresh`：仅允许 `Origin: https://pickarm.github.io` 的跨域请求；解密前端持有的 `session` 后向 GitHub 换取新访问令牌并旋转加密会话，再次校验账号与单仓库写权限。半年内使用一次即可长期维持登录；仅在授权真正吊销/失效时返回 `401 (reauth: true)`，GitHub 临时故障返回 `502 (reauth: false)`。
- `GET /rules/...` 与 `HEAD /rules/...`：通过仓库 Git 协议 `info/refs` 实时获取 `main` 分支最新提交哈希（3 秒窗口合并多文件并发，支持 `?fresh=1` 强制重查），按固定提交哈希拉取 `personal/` 下的规则列表，并以 `Cache-Control: no-store` 与 `ETag` 返回，规避 GitHub Raw 的 5 分钟分支缓存；上游异常时自动降级到 `main` 分支 Raw 地址。
