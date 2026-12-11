# 真实后端思维导图冒烟（#1482 P2-2）

真浏览器（Playwright/Chromium）→ 真前端（`next dev`）→ **真 RDLens 后端**
（`127.0.0.1:5056`）的端到端冒烟，覆盖：

1. postMessage 握手（`research-v0` ready/token）后嵌入式 shell 启动；
2. 真实 `GET /v1/research/.../mind-maps` 历史列表；
3. 真实 `GET /v1/research/.../mind-maps/{job_id}` 节点树；
4. 真实节点会话 `POST /v1/research/.../chat/sessions`、本次运行首轮
   `POST /v1/research/.../chat`（202 受理），并 `GET .../chat/sessions/{session_id}`
   回读 `first_turn_state=accepted`，最后打开节点会话面板。

每次运行默认生成新的节点会话 id（`RD_E2E_SESSION_ID` 可覆盖），因此断言的是
**本次**首轮提交，不会复用上一条已 accepted 的旧会话。

## 反 mock 契约

本目录的 spec **不注册** `page.route('**/v1/research/**')`，也不 `route.fulfill`
任何 API。`/v1/research/**` 的请求全部离开浏览器、打到真实后端；证据里每条响应
都带后端生成的 `x-request-id`（`research-http.json`）。

唯一允许的 `page.route` 是宿主页 `/__e2e_host`：真实部署里该宿主由 RDLens 主页面
提供，测试用最小 HTML 复刻同一个 postMessage 握手（含 token 注入）。它不是 API
mock，也不改写任何 `/v1/research` 数据。

## 前置条件

| 依赖 | 要求 |
|---|---|
| 后端 | `http://127.0.0.1:5056` 已启动，`/health` 返回 200 |
| CORS | 后端允许前端 origin（本配置为 `http://127.0.0.1:3000`）|
| 数据 | 固定 project / 已完成的 mind map job / 节点（默认见下方 env）|
| 前端依赖 | `cd frontend && npm ci`（首次）|
| inotify | `fs.inotify.max_user_watches` 有余量；不足时 `next dev` 会 ENOSPC，见「排障」|

后端不要求 GPU：节点会话第一条消息会真实提交并受理（`POST .../chat` 返回 202），
随后 generation 在无模型凭据环境里会以 `credential_unreadable` 失败。这是
**后端真实返回**。测试断言会话创建 / 历史读取 / 节点树 / 面板打开 / 本次
`POST .../chat` 202 受理 / 会话 `first_turn_state=accepted`，**不断言模型 answer，
也不要求 generation 成功**，不会进入 GPU 推理。

### 宿主 JWT

测试用 `node:crypto` 按后端 `create_jwt` 的同一 claims（`sub/username/email/role/
iat/nbf/exp`，HS256）在测试内现签宿主 JWT（也接受外部注入的现成 token），
再调用真实 `POST /v1/research/projects/{project_id}/bootstrap` 换 research token。
不依赖任何额外 mint 脚本。
三种提供方式（优先级从高到低）：

```bash
# 1) 现成 JWT 文件
export RD_E2E_AUTH_TOKEN_FILE=/tmp/e2e_host_jwt.txt
# 2) 直接给 JWT
export RD_E2E_AUTH_TOKEN='eyJ...'
# 3) 给后端签名密钥，测试内 HS256 现签
export RD_E2E_AUTH_JWT_SECRET='...'
```

## 运行

```bash
cd frontend

# 单次
RD_E2E_AUTH_TOKEN_FILE=/tmp/e2e_host_jwt.txt \
  npx playwright test -c playwright.real-backend.config.ts

# 连续 3 次（验收要求）
for i in 1 2 3; do
  RD_E2E_AUTH_TOKEN_FILE=/tmp/e2e_host_jwt.txt \
    npx playwright test -c playwright.real-backend.config.ts --reporter=line || break
done
```

配置会自己起 `npx next dev -H 127.0.0.1 -p 3000`（不用已有 server，避免 env 串台）。
默认 3000 端口被占用时用 `RD_E2E_FRONTEND_PORT` 换端口，并同步改后端 CORS。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RD_E2E_BACKEND_URL` | `http://127.0.0.1:5056` | 真实后端 |
| `RD_E2E_FRONTEND_HOST` / `RD_E2E_FRONTEND_PORT` | `127.0.0.1` / `3000` | 前端监听 |
| `RD_E2E_PROJECT_ID` | 见 spec | 固定测试项目 |
| `RD_E2E_JOB_ID` | 见 spec | 已完成的 mind map job |
| `RD_E2E_NODE_ID` / `RD_E2E_NODE_TITLE` | `n002` / `Trial design and population` | 断言用节点 |
| `RD_E2E_SESSION_ID` | 每次运行随机 `sess_pw_real_n002_<12hex>` | 可覆盖；默认不复用旧会话 |
| `RD_E2E_AUTH_TOKEN` / `_FILE` / `_JWT_SECRET` | — | 宿主 JWT 三选一 |
| `PLAYWRIGHT_CHROMIUM_PATH` | — | 自定义 Chromium 可执行文件 |

## 证据

通过用例也会落盘（`e2e/.artifacts/` 已 gitignore）：

```
frontend/e2e/.artifacts/real-backend/evidence/
├── research-http.json        # 浏览器侧每个 /v1/research 请求/响应 + x-request-id
├── first-turn.json           # 本次首轮 202 受理回执 + 会话 first_turn_state
├── mind-map-real-backend.png # 节点树 + 节点详情 + 节点会话面板截图
└── browser-console.log       # 浏览器 error/warning/pageerror
```

`research-http.json` 中应至少出现（全部带后端 `req_...`）：

- `GET .../mind-maps?limit=20`
- `GET .../mind-maps/{job_id}`
- `POST .../chat/sessions`
- `GET .../chat/sessions/{session_id}?limit=50&order=desc`
- `POST .../chat` 至少一次 `202`（本次首轮受理；随后的 attach 可能因 generation
  已终止返回其他状态）

`first-turn.json` 记录同一 session 的 `generation_id`、POST 的 `x-request-id`，
以及测试从 `/research` iframe 内回读的 `firstTurnState=accepted`。

## 排障

| 现象 | 原因 / 处理 |
|---|---|
| iframe 一直 spinner，shell 不出现 | 前端不是嵌入式模式：确认 `NEXT_PUBLIC_RD_EMBEDDED_MODE=true`、`NEXT_PUBLIC_RD_GATEWAY_URL` 指向 5056、`NEXT_PUBLIC_RD_PARENT_ORIGIN` 精确等于宿主 origin；宿主 token 的 claims 必须含 `sub/project_id/role/scopes` |
| 跳 `/notebooks` | 同上，`isEmbeddedMode()` 为 false。**必须用 `next dev`（Turbopack）**：webpack 只内联 `process.env.NEXT_PUBLIC_X` 静态访问，`config.ts` 的计算键访问会退化为空值 |
| `next dev` 报 `ENOSPC` / 卡死 | IDE 占满 inotify watch：`sudo sysctl -w fs.inotify.max_user_watches=2097152`（本机 Trae IDE 常占 44 万+）|
| 401 / `authentication_required` | 宿主 JWT 过期或密钥不对；重签后再 bootstrap |
| `422 session_contract_unsupported` | 会话接口必须带 `X-Research-Session-Contract: research-session-v1` 和 `X-Research-Mind-Map: v1` |
| 节点会话面板显示 `credential_unreadable` | 无模型凭据环境下的真实 generation 失败；不是 mock/前端的错，v1 冒烟不要求模型成功 |

## 范围

- 不启动 worker、不生成新 mind map、不等待模型完成；节点会话真实提交首轮并
  断言受理（202 + `first_turn_state=accepted`），generation 可在
  `credential_unreadable` 失败，不进入 GPU 推理。
- 不覆盖 SSE 增量、引用点击、导出等交互；那些属于后续真实链路回归。
