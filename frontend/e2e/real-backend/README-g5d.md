# G5-D 真实浏览器权限/取消/审计端到端（B1–B5）

真浏览器（Playwright/Chromium）→ 真前端（`next dev`）→ **真 RDLens 后端** + 真
PostgreSQL/auth 的端到端用例与 harness：覆盖 #1493 设计 §3.5/§5 的 B1–B5。

> **本轮（2026-12-17）未运行真实浏览器 / live / preflight**：只落 harness 与 spec，
> 做静态类型检查与既有 jsdom 单测。真实运行需满足「运行门禁」（见下）。

## 文件

- `g5d-permission-audit.spec.ts`：B1–B5 五个串行用例（新增）。
- `g5d-harness.ts`：宿主握手/bootstrap、受限 SSE fixture、生命周期变更（撤权/冻结
  版本/consent 失效）、HTTP/审计/截图/console 证据记录。
- `README-g5d.md`：本文件。
- 复用既有 `mind-map-real-backend.spec.ts` 的配置与宿主 JWT 约定
  （`playwright.real-backend.config.ts` 的 `testDir=./e2e/real-backend`）。

## 反 mock 契约

与既有真实后端冒烟相同：

- **不注册** `page.route('**/v1/research/**')`，不 mock 任何 `/v1/research/**` 请求；
- 浏览器发出的业务请求全部到达真实后端，证据 JSON 中每条响应必须带后端
  `x-request-id`（由 harness 记录并断言）；
- 唯一允许的 `page.route` 是宿主文档 `/__e2e_host`（复刻 RDLens 主页面 postMessage
  `research-v0` ready/token 握手，iframe 指向真实 `/research`）。

## B1–B5 覆盖

| 用例 | 行为 | 关键断言 |
|---|---|---|
| B1 | 提交前撤权 / 冻结版本 / consent 漂移 | 稳定错误码（HTTP body `code` 与 UI `data-error-code` 一致）、无新 task、无正数 usage、审计只允许 denied 语义、无自动重试 |
| B2 | 运行中取消（第二上下文撤权共用同一任务/审计/usage 断言，本 spec 走 UI 取消路径） | `POST .../jobs/{job_id}/cancel` → UI/任务 API `cancelled`；job/会话 detail 无正数 usage；审计保留取消前事件，显式 `event_types=job.cancelled` 仅有终态 cancelled 唯一事件、无 `job.failed`；DOM 无 `0 in / 0 out` |
| B3 | 已发送失败（`outcome_unknown`） | UI 出现 `research-submission-status[data-kind="outcome_unknown"]` 或含 unknown 的稳定错误；job 终态 `failed`、唯一 `failure_code`；不自动重试（`POST /chat` 仅 1 次且带 `Idempotency-Key`）；job/session detail 无正数 usage；审计含 `external_failed` 或 `external_outcome_unknown`、无 `external_completed`，显式 `job.failed` 存在、`job.cancelled` 不含该 job |
| B4 | 受限会话 detail / SSE / lookup | 受限会话标题/受限提示可见；detail 与 lookup 不出现正数 usage 与 forbidden keys（citations/thinking/context_report/context_assembly/verification/degradations），保留 `model_calls`/受限行；受限 SSE 仅 answer/usage/done，usage 帧 `0/0`、answer delta 为空，`Last-Event-ID` replay 仅返回 `event_id > cursor`（cursor>=max 时仅 done）；DOM 不显示 `0 in / 0 out`（显示未知/受限）。保存初次 SSE 与 replay SSE JSON |
| B5 | 撤权 / 冻结版本 / consent 变化后 resume | 写作恢复路径（`WritingComposeDialog` → `POST .../writing`，优先 `writing-resume-job`，否则 `writing-send`）被拒：稳定错误码（4 个错误节点之一），或 consent 漂移被 UI 同意闸门零发送阻断；不自动重试、无新 job、审计只允许 denied、job/session detail 无正数 usage，DOM 无 `0 in / 0 out` |

每个用例运行前后由 harness 保存 `DOM 截图 + 截图时刻 DOM 文本/usage 扫描 + HTTP JSON +
audit JSON + console log + summary.json`。用例之间串行（`workers=1`、
`test.describe.configure({ mode: 'serial' })`）；每个用例由 `withG5d` 调用外部
lifecycle 的 `snapshot` / `restore` 来控制面变更回滚。测试 project/source/note/session
必须由运行环境预先隔离提供，spec 不自行创建或清理这些资源；跑后由环境流程清理测试产物。

## 运行门禁（本轮未执行）

运行前必须同时满足：

1. G5-A 权限/受限投影契约、G5-B 审计/取消契约、G5-C 权限/取消/resume 后端已合并并可
   在本地真实环境启动（本 branch 基于的 Fork main 只包含 G5-A 的既有契约；若后端尚未
   提供 `job.cancelled` / `job.failed` 审计与确定性 resume 拒绝，B2/B3/B5 会按契约失败，
   **不要**为让用例变绿而 mock 后端或放宽断言）；
2. 真实后端（`RD_E2E_BACKEND_URL`，默认 `http://127.0.0.1:5056`）、真实 PostgreSQL、真实
   auth 已启动，`/health` 200，CORS 允许前端 origin；
3. 隔离的测试 project / source / note / session / model（不得复用生产项目），并验证
   跑后清理；
4. 需要真实模型调用的 B2/B3 使用隔离的小规模模型/上游失败可控的测试 provider；本仓库
   不提供 mock provider，也不得在测试里拦截 `/v1/research/**`；
5. 按 owner 口径执行 preflight 后再运行；运行方式：

```bash
cd frontend

# 前提：先准备隔离 fixtures 并把下列环境变量注入（见「环境变量」），且
# RD_E2E_G5D_LIFECYCLE_URL 指向一个只在受控测试环境提供的生命周期控制面
# （revoke_source / freeze_version / invalidate_consent / snapshot / restore）。
RD_E2E_G5D_ENABLED=1 \
RD_E2E_AUTH_TOKEN_FILE=/path/to/host_jwt.txt \
RD_E2E_G5D_LIFECYCLE_URL=http://127.0.0.1:5057/g5d/lifecycle \
RD_E2E_G5D_LIFECYCLE_TOKEN=... \
  npx playwright test -c playwright.real-backend.config.ts g5d-permission-audit.spec.ts
```

未设置 `RD_E2E_G5D_ENABLED=1` 时整个 spec 为 `test.skip`（避免误触真实环境和真实
DB 写入）。`playwright.real-backend.config.ts` 只启动 `next dev`，不负责启动/重置后端；
lifecycle 控制面与 fixtures 属于运行环境准备，不在本分支内实现（不在 Fork 的 scope）。

### 需要运行环境提供的 fixtures

| 输入 | 说明 |
|---|---|
| project | 隔离项目（默认沿用既有真实冒烟 project id，可用 `RD_E2E_PROJECT_ID` 覆盖）|
| source / source search | B1/B2/B5 用于上下文范围与撤权对象；`RD_E2E_G5D_SOURCE_ID` / `RD_E2E_G5D_SOURCE_SEARCH` |
| 模型 | B1/B2/B3/B5 各需一个已配置模型 id（`RD_E2E_G5D_B{1,2,3,5}_MODEL_ID`）；B2/B3 需慢/失败可控的测试模型或上游 |
| B5 撤权/冻结对象 | `RD_E2E_G5D_B5_SOURCE_ID`（可选，缺省回落到 `RD_E2E_G5D_SOURCE_ID`）|
| 受限会话 | `RD_E2E_G5D_RESTRICTED_SESSION_ID`（及其列表标题 `RD_E2E_G5D_RESTRICTED_SESSION_TITLE`，用于在历史面板定位；未提供时按 `/受限|Restricted/` 文本匹配）|
| 受限 lookup | `RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN`：一个受限无可见 submission 的 draft token |
| 受限 SSE fixture | `RD_E2E_G5D_RESTRICTED_SSE_FIXTURE`（JSON 文件）：`{path?, headers?, body?, last_event_id?}`，用于在已认证会话上复放受限 SSE / Last-Event-ID；`path` 默认为 `/chat`，也可指向受限会话流路径 |
| B5 note | `RD_E2E_G5D_B5_NOTE_ID`：可进入 write-full 的已授权 note；若当前用户被撤权则由 UI 受控阻断路径覆盖 |
| lifecycle | `RD_E2E_G5D_LIFECYCLE_URL` / `_TOKEN`：测试侧控制 `revoke_source` / `freeze_version` / `invalidate_consent` 与 `snapshot` / `restore` 的真实后端动作 |

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RD_E2E_G5D_ENABLED` | 未设置 | 必须为 `1` 才会执行；否则全部 skip |
| `RD_E2E_BACKEND_URL` | `http://127.0.0.1:5056` | 真实后端 |
| `RD_E2E_PROJECT_ID` | `usr_24_14cef18fae344a138ca35fca58b3768d` | 隔离项目 |
| `RD_E2E_G5D_SOURCE_ID` / `_SOURCE_SEARCH` | 无 | 上下文范围源 id / 搜索词 |
| `RD_E2E_G5D_LIFECYCLE_URL` / `_TOKEN` | 无 | 外部 lifecycle 控制面（必填）|
| `RD_E2E_G5D_B1_MODE` | `revoke_source` | `revoke_source` / `freeze_version` / `invalidate_consent` |
| `RD_E2E_G5D_B{1,2,3,5}_MODEL_ID` | 无 | 各用例模型 id |
| `RD_E2E_G5D_B2_SLOW_TIMEOUT_MS` | `90000` | 等待 B2 任务进入 running 的上限 |
| `RD_E2E_G5D_B3_SETTLE_MS` | `8000` | B3 终态后观察无自动重试的静默窗口 |
| `RD_E2E_G5D_RESTRICTED_SESSION_ID` / `_TITLE` | 无 | B4 受限会话 |
| `RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN` | 无 | B4 受限 lookup |
| `RD_E2E_G5D_RESTRICTED_SSE_FIXTURE` | 无 | B4 受限 SSE / replay 请求夹具 |
| `RD_E2E_G5D_B5_NOTE_ID` | 无 | B5 写作用 note |
| `RD_E2E_G5D_B5_MODE` | `revoke_source` | B5 的漂移模式（同上三选一）|
| `RD_E2E_AUTH_TOKEN` / `_FILE` / `_JWT_SECRET` | — | 宿主 JWT（沿用既有真实后端配置）|

## 证据目录

通过/失败均写 `frontend/e2e/.artifacts/real-backend/g5d/<slug>/`（`<slug>` 为
`b1`…`b5`；已在 `.gitignore` 中），并作为 Playwright attachment 附加：

```
frontend/e2e/.artifacts/real-backend/g5d/bN/
├── http.json              # 浏览器/直连 API 的请求+响应、x-request-id、SSE 原文
├── audit.json             # 全部 /egress-audit 请求/响应（默认与显式 event_types）
├── console.log            # 浏览器 console error/warning/pageerror
├── page.png               # 终态 DOM 截图
├── dom.txt / dom.html     # 截图时刻可见 DOM 文本 / body HTML
├── summary.json           # 用例关键断言、审计增量、step、lifecycle 记录
└── (B4) restricted-sse-initial.json
         restricted-sse-replay.json
         restricted-detail.json
         restricted-lookup.json
```

evidenceDir 与 `G5dRecorder.flush()` 对齐；`audit.json` 从 recorder 记录中筛选
`/egress-audit` 请求/响应生成，`http.json` 同时保留完整记录（含 SSE 原文）。

## 已知限制 / 注意

- 本分支 UI 仅做 B1–B5 所需适配：受限/未知 usage 不渲染成 `0 in / 0 out`、取消按钮
  （任务列表 queued/running/cancelling）、稳定错误码透出（`data-error-code`）、
  写作恢复拒绝/阻断的错误展示。没有新增审计查看器、批量取消或重试 UI。
- B1 的 `invalidate_consent` 漂移可能在 UI 同意闸门直接阻断（POST 未发出）；此时断言为
  「零请求 + 稳定错误/同意提示、无 job/usage」而不是强求 HTTP 错误码。
- B2 的「第二上下文撤权」由外部 lifecycle 与后端契约驱动；本轮不运行，故以
  `RD_E2E_G5D_B2_*` 环境前提记录，未做超出契约的断言。
- B4 的 SSE 复放夹具需由 RDLens 侧提供受限会话/请求上下文；若真实后端的受限流
  路径与 `fixture.path` 不一致，通过环境变量调整，不改 mock 路径。
- B5 的 `WritingComposeDialog` 需要先由真实 note 进入 write-full；若 note 已被撤权，
  UI 走受控阻断断言（零发送）。
- 本轮未跑 preflight/live/真实浏览器，因此报告中的 TC 结果均为静态/单测与类型检查，
  真实用例结果待门禁后填写。
