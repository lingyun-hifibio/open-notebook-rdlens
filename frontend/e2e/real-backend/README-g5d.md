# G5-D 真实浏览器权限/取消/审计端到端（B1–B5）

真浏览器（Playwright/Chromium）→ 真前端（`next dev`）→ **真 RDLens 后端** + 真
PostgreSQL/auth 的端到端用例与 harness：覆盖 #1493 设计 §3.5/§5 的 B1–B5。

> **当前未运行真实浏览器 / live / preflight / 真实 Provider**：只落 harness、spec
> 与必要 UI 适配，并做静态类型检查与既有 jsdom 单测。真实运行需满足「运行门禁」（见下）。

## 文件

- `g5d-permission-audit.spec.ts`：B1–B5 五个串行用例。
- `g5d-harness.ts`：宿主握手/bootstrap（目标 shell 与 legacy `/research?legacy=1`
  coverage 后台任务 UI）、证据记录与脱敏落盘、生命周期变更
  （撤权/冻结版本/consent 失效）、受限 SSE fixture/解析、审计拉取与字段校验、
  目标会话/写作 compose 操作。
- `g5d-redaction.ts`：证据脱敏（敏感 header/字段/URL/token/`Bearer`/JWT）与
  唯一 run 证据目录。
- `README-g5d.md`：本文件。
- 复用既有 `mind-map-real-backend.spec.ts` 的配置与宿主 JWT 约定
  （`playwright.real-backend.config.ts` 的 `testDir=./e2e/real-backend`）。

## 反 mock 契约

- **不注册** `page.route('**/v1/research/**')`，不 mock 任何 `/v1/research/**` 请求；
- 浏览器发出的业务请求全部到达真实后端，证据 JSON 中每条响应必须带后端
  `x-request-id`（由 harness 记录为 `HttpRecord.requestId`/响应头并保留在证据中；
  本 spec 不逐条断言该头非空）；
- 唯一允许的 `page.route` 是宿主文档 `/__e2e_host`（复刻 RDLens 主页面 postMessage
  `research-v0` ready/token 握手，iframe 指向真实 `/research`）。

## B1–B5 覆盖

| 用例 | 行为                                                                                                                              | 关键断言                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1   | 提交前撤权 / 冻结版本 / consent 漂移（`RD_E2E_G5D_B1_MODE`）                                                                      | 稳定错误码（HTTP body `code` 与 UI `data-error-code` 一致；`invalidate_consent` 允许 UI 同意闸门零发送阻断），无新 task、无正数 usage，审计新增只允许 `external_failed` 且 `status=denied`，无自动重试 POST /chat，DOM 无 `0 in / 0 out`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| B2   | 运行中取消（legacy `/research?legacy=1` 的真实 coverage 后台任务；第二上下文撤权共用同一审计/usage 断言，本 spec 走 UI 取消路径） | 进入 legacy Chat 的 coverage 作用域 `all_selected` 发送 `POST /chat`（202 响应给出 `job_id`/`session_id`），Activity 历史卡片回源 `coverage-job-details` 后通过 `cancel-<job_id>` 发出 `POST .../jobs/{job_id}/cancel` → UI/任务 API `cancelled`；job/会话 detail usage 若出现只能是合法非负整数，未知/缺失不等于 0；审计保留取消前事件，显式 `event_types=job.cancelled` 仅 1 条终态 cancelled 事件（`cancelling` 非终态），无 `job.failed`；刷新后仍显示 cancelled；DOM 无 `0 in / 0 out`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| B3   | 已发送失败（legacy coverage 后台任务；`RD_E2E_G5D_B3_OUTCOME`：`deterministic_failed` 默认 / `sent_unknown`）                     | 两种 outcome 均要求 job 终态 `failed` 且 `coverage.generation.state` 分别匹配 `deterministic_failed` / `outcome_unknown`，`coverage.generation.failure_code` 为稳定码（sent_unknown 含 `outcome_unknown` 语义）；`deterministic_failed` 不显示 `coverage-outcome-unknown` 确认，审计含 `external_failed/status=failed`（detail `failure_code` 稳定码）与绑定 job 的 `job.failed`，无 `external_outcome_unknown`、无 `external_completed`。`sent_unknown` UI 显示 `coverage-outcome-unknown` 确认，`coverage-retry-trigger` 打开计费风险确认对话框（`coverage-retry-description`，只需关闭确认，不实际点击重试），审计含 `external_outcome_unknown/status=outcome_unknown`（detail `failure_code` 含 unknown）且无 `external_failed/failed`。两者：`POST /chat` 仅 1 次且带 `Idempotency-Key`，静默窗口无自动重试/新 job、无隐式 `POST .../jobs/{job_id}/retry`，usage 未知（无正数、缺失/null 不渲染为 0）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| B4   | 受限会话 detail / SSE / lookup                                                                                                    | 受限标题/提示可见；detail 与 lookup 白名单校验（无 `context_assembly`、无正数 usage、`citations`/`thinking`/`context_report`/`verification` 仅允许受限投影形态、保留 `model_calls`/受限行，usage 仅允许受限零哨兵字段；受限 assistant 行允许 non-bound `content=null`/空串，或 bound 固定占位 `内容因资料权限变化不可用` 且 `available=false`）；受限 SSE 仅 answer/usage/done，usage 帧 `0/0`、answer delta 空；`Last-Event-ID` replay 游标单调（非终态帧 `event_id > cursor`，done 允许 `event_id <= cursor`；cursor >= max 时只允许 done）；保存初次与每次 replay SSE、detail、lookup JSON；刷新后 DOM 仍显示受限/未知、无 `0 in / 0 out`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| B5   | 撤权 / 冻结版本 / consent 变化后 resume                                                                                           | 源漂移模式（`revoke_source` 与 `freeze_version`+`source_version`）在基线写入前经真实左栏范围控件 `selectSourceScope` 选中 `RD_E2E_G5D_B5_SOURCE_ID`（缺省回落 `RD_E2E_G5D_SOURCE_ID`），使 compose 的 `base_scope.source_ids` 绑定同一来源；真实写作用 note 进入 `WritingComposeDialog`；当前 spec 仅在同一个 compose 会话内自建基线：若尚未显示 `writing-resume-job`，用 `writing-query` + `writing-send` 建立 failed/cancelled 的分段写作 job，等待 job 终态后再显示 resume 按钮；若基线 job 成功完成或未出现 resume 按钮则显式失败，不回落到普通 `writing-send`。刷新/重挂载不恢复该内存态，spec 不读取预置 `data-resume-job-id` 作为入口。lifecycle mutate 后点击 resume：`POST .../writing` 必须带 `X-Research-Writing-Resume: <job_id>` 且 `X-Research-Writing-Context: v1`。**同步拒绝分支**按模式/冻结对象分别匹配 allowlist（G5-C 契约码：source access 仅 source/access 撤权稳定码；version 含 409 `session_context_changed`/`writing_context_changed`；consent 仅 consent 族，非 G5-C 的 policy/egress/model 码与无关可用性码不在集合内）：`revoke_source`→source 稳定码；`invalidate_consent`→consent 稳定码；`freeze_version`+`source_version`→version 稳定码；`freeze_version`+`note_version`→仅 HTTP 409 `note_revision_conflict`（400/403/404 即使携带该码也失败）；`model_execution_revision` 同步 4xx 不允许（走异步 202 分支）。要求 HTTP 4xx、body `code` 与 UI `data-error-code` 一致、无新 job；`invalidate_consent` 可被 UI 同意闸门零发送阻断。G5-C fix7 下 `note_snapshot_unavailable`/`note_dependency_unavailable` 为 503 可重试环境/依赖故障（不收敛既有 Generation/Job）；遇到 5xx 或可重试码 spec 显式失败，不计为漂移稳定拒绝。**异步分支**（仅 `RD_E2E_G5D_B5_MODE=freeze_version` + `RD_E2E_G5D_B5_FREEZE_KIND=model_execution_revision`，按 G5-C 契约）要求 resume 返回 HTTP 202、创建 1 个与基线不同的新 job，worker 发送前失败为 `writing_segment_not_sent`（或 `revision_changed`），外部审计仅 `external_failed/status=denied` 且绑定新 job、`detail.failure_code` 为 `revision_changed`/`writing_segment_not_sent`，显式 `event_types=job.failed` 唯一绑定新 job 且 `status=failed`/`detail.failure_code` 为发送前稳定码；无自动重试。两分支均要求基线 job 的晚到审计事件按事件身份 + 绑定基线 job + 服务端时间锚点（`max(基线事件最晚 created_at, 快照响应服务器时间)`）窄化排除（不按 job id 整体剔除），并显式断言晚到事件无正数/非数值 usage；`created_at <= 服务端锚点` 且早于变更请求时刻才可视为晚到基线事件，锚点缺失时全部留在新增集合（fail-closed），时间缺失/不可解析或晚于锚点/变更时刻的事件留在新增集合严格校验；新增集合同样拒绝正数与非数值 usage；无其他外发/成功审计、无正数 usage、DOM 无 `0 in / 0 out` |

每个用例结束（通过或异常）由 harness 保存 `DOM 截图 + 截图时刻 DOM 文本/usage 扫描 + HTTP JSON +
audit JSON + console log + summary.json`；DOM 采样时机为：B1/B3 仅结束后，B2/B4 为刷新前/后（B4 另含初始），B5 为漂移前与 resume 后，异常路径额外保存失败截图/DOM。用例之间串行（`workers=1`、
`test.describe.configure({ mode: 'serial' })`）；每个用例由 `withG5d` 调用外部
lifecycle 的 `snapshot` / `restore` 来控制面变更回滚（`restore` 在 `finally` 中执行，
restore 失败会保留在错误/证据中）。测试 project/source/note/session 必须由运行环境
预先隔离提供，spec 不自行创建或清理这些资源；跑后由环境流程清理测试产物。
用例异常退出时同样会尝试保存 `page.png` 与 `dom.txt`/`dom.html`，避免失败路径只有
HTTP/console 证据。

### lifecycle 控制面动作契约

`g5d-harness.ts` 的 `G5dLifecycle` 以 JSON `POST` 到 `RD_E2E_G5D_LIFECYCLE_URL`，
`action` 字段区分动作，`project_id` 始终附带；由门禁环境的外部生命周期控制面
（不在本 Fork 仓库内）实现：

- `snapshot` / `restore`：`{ action: "snapshot", project_id }` 返回可序列化的权限/版本
  快照；`{ action: "restore", project_id, snapshot }` 恢复快照。
- `revoke_source`：`{ action: "revoke_source", project_id, source_id }`。
- `invalidate_consent`：`{ action: "invalidate_consent", project_id }`（无 source 字段）。
- `freeze_version`：`{ action: "freeze_version", project_id, freeze_target, ... }`，
  `freeze_target` 必须明确为以下之一，不能只用 `source_id` 冒充冻结：
  - `source_version`：带 `source_id`，可选 `revision`（`RD_E2E_G5D_B1_FREEZE_REVISION`）；
  - `note_version`：带 `note_id`（B5 取 `RD_E2E_G5D_B5_NOTE_ID`），可选 `revision`；
  - `model_execution_revision`：带 `model_id` 与 `execution_revision`（`RD_E2E_G5D_B5_FREEZE_REVISION`）。

同一用例多次 DOM 采样（如 B2/B4 刷新前后、B5 漂移前后）写入
`<label>/page.png`、`<label>/dom.txt`、`<label>/dom.html`，不会互相覆盖。

## 运行门禁（当前未执行）

运行前必须同时满足：

1. G5-A 权限/受限投影契约、G5-B 审计/取消契约、G5-C 权限/取消/resume 后端已合并并可
   在本地真实环境启动（当前 G5-B 已随 PR #1712 合入 main `5408387d7`（head `99fee02e4`）；
   G5-C PR #1715 已合入 main（PR head `b8537fc3`、merge commit `fa2376bf`，
   2026-12-18T01:57:35Z；含 fix7：写作 503 恢复不收敛既有 Generation/Job，
   `writing_rejection_is_permanent` 仅永久 4xx 收敛），真实运行前需以包含该 merge commit 的
   main 或最终重对齐 commit 启动；
   若后端尚未提供 `job.cancelled` / `job.failed` /
   `external_outcome_unknown` 审计、受限投影或确定性 resume 拒绝，相应 case 会按契约
   失败，**不要**为让用例变绿而 mock 后端或放宽断言）；
2. 真实后端（`RD_E2E_BACKEND_URL`，默认 `http://127.0.0.1:5056`）、真实 PostgreSQL、真实
   auth 已启动，`/health` 200，CORS 允许前端 origin；
3. 隔离的测试 project / source / note / session / model（不得复用生产项目），并验证
   跑后清理；
4. 需要真实模型调用的 B2/B3/B5 使用隔离的小规模模型/上游失败可控的测试 provider；本仓库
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

| 输入                   | 说明                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| project                | 隔离项目（默认沿用既有真实冒烟 project id，可用 `RD_E2E_PROJECT_ID` 覆盖）                                                                                                                                                                                                                                                                 |
| source / source search | B1/B2/B3/B5 用于上下文范围与撤权对象（B5 的 source 漂移模式必须经真实范围控件绑定来源）；`RD_E2E_G5D_SOURCE_ID` / `RD_E2E_G5D_SOURCE_SEARCH`                                                                                                                                                                                               |
| 模型                   | B1/B2/B3/B5 各需一个已配置模型 id（`RD_E2E_G5D_B{1,2,3,5}_MODEL_ID`）；B2 需慢/可取消，B3 需按 outcome 可控失败，B5 需使分段写作 job 进入 failed/cancelled 以暴露 resume 按钮                                                                                                                                                              |
| B1/B5 冻结对象         | `RD_E2E_G5D_B{1,5}_FREEZE_KIND`：`source_version`（B1 默认）/`note_version`（B5 默认）/`model_execution_revision`；`RD_E2E_G5D_B1_FREEZE_REVISION` / `RD_E2E_G5D_B5_FREEZE_REVISION` 可选 revision；B5 `RD_E2E_G5D_B5_SOURCE_ID` 缺省回落 `RD_E2E_G5D_SOURCE_ID`；B1 note 用 `RD_E2E_G5D_B1_NOTE_ID`（B5 note 用 `RD_E2E_G5D_B5_NOTE_ID`） |
| 受限会话               | `RD_E2E_G5D_RESTRICTED_SESSION_ID`（及其列表标题 `RD_E2E_G5D_RESTRICTED_SESSION_TITLE`，用于在历史面板定位；未提供时按 `/受限                                                                                                                                                                                                              | Restricted/`文本匹配）；可为 non-bound 受限会话（assistant 行`content=null`/空串），或 bound 受限会话（固定占位 `内容因资料权限变化不可用`且`available=false`），spec 两种形状均按相应投影断言 |
| 受限 lookup            | `RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN`：一个受限无可见 submission 的 draft token                                                                                                                                                                                                                                                              |
| 受限 SSE fixture       | `RD_E2E_G5D_RESTRICTED_SSE_FIXTURE`（JSON 文件）：`{body, path?, headers?, idempotency_key?, last_event_id?}`，`body` 必填且必须为 JSON 对象，用于在已认证会话上复放受限 SSE / Last-Event-ID；`path` 默认为 `/chat`，也可指向受限会话流路径                                                                                                |
| B5 note                | `RD_E2E_G5D_B5_NOTE_ID`：可进入 write-full 的已授权 note；若当前用户被撤权则由 UI 受控阻断路径覆盖；`B5_FREEZE_KIND=model_execution_revision` 时 resume 走 202 新 job 异步发送前失败分支（见 B5 行）                                                                                                                                       |
| lifecycle              | `RD_E2E_G5D_LIFECYCLE_URL` / `_TOKEN`：测试侧控制 `revoke_source` / `freeze_version` / `invalidate_consent` 与 `snapshot` / `restore` 的真实后端动作                                                                                                                                                                                       |

### 环境变量

| 变量                                                                | 默认值                                    | 说明                                                                                                                                           |
| ------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `RD_E2E_G5D_ENABLED`                                                | 未设置                                    | 必须为 `1` 才会执行；否则全部 skip                                                                                                             |
| `RD_E2E_BACKEND_URL`                                                | `http://127.0.0.1:5056`                   | 真实后端                                                                                                                                       |
| `RD_E2E_PROJECT_ID`                                                 | `usr_24_14cef18fae344a138ca35fca58b3768d` | 隔离项目                                                                                                                                       |
| `RD_E2E_G5D_SOURCE_ID` / `_SOURCE_SEARCH`                           | 无                                        | 上下文范围源 id / 搜索词                                                                                                                       |
| `RD_E2E_G5D_LIFECYCLE_URL` / `_TOKEN`                               | 无                                        | 外部 lifecycle 控制面（必填）                                                                                                                  |
| `RD_E2E_G5D_B1_MODE`                                                | `revoke_source`                           | `revoke_source` / `freeze_version` / `invalidate_consent`                                                                                      |
| `RD_E2E_G5D_B1_FREEZE_KIND` / `_B1_FREEZE_REVISION` / `_B1_NOTE_ID` | `source_version` / 无 / 无                | B1 `freeze_version` 的目标与 revision；`note_version` 需 noteId                                                                                |
| `RD_E2E_G5D_B4_CONTRACT_MODE`                                       | `c05-v1`                                  | B4 受限 SSE 请求的 `X-Research-Contract` 值；默认 `c05-v1` 要求后端开启 C-05/context-execution，未开启时需设为 `v1`，否则受限 SSE 可能返回 426 |
| `RD_E2E_G5D_B{1,2,3,5}_MODEL_ID`                                    | 无                                        | 各用例模型 id                                                                                                                                  |
| `RD_E2E_G5D_B2_SLOW_TIMEOUT_MS`                                     | `90000`                                   | 等待 B2 任务进入 running 的上限                                                                                                                |
| `RD_E2E_G5D_B3_OUTCOME`                                             | `deterministic_failed`                    | `deterministic_failed` / `sent_unknown`                                                                                                        |
| `RD_E2E_G5D_B3_SETTLE_MS`                                           | `8000`                                    | B3 终态后观察无自动重试的静默窗口                                                                                                              |
| `RD_E2E_G5D_RESTRICTED_SESSION_ID` / `_TITLE`                       | 无                                        | B4 受限会话                                                                                                                                    |
| `RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN`                                 | 无                                        | B4 受限 lookup                                                                                                                                 |
| `RD_E2E_G5D_RESTRICTED_SSE_FIXTURE`                                 | 无                                        | B4 受限 SSE / replay 请求夹具                                                                                                                  |
| `RD_E2E_G5D_B5_NOTE_ID`                                             | 无                                        | B5 写作用 note                                                                                                                                 |
| `RD_E2E_G5D_B5_MODE`                                                | `revoke_source`                           | B5 的漂移模式（同上三选一）                                                                                                                    |
| `RD_E2E_G5D_B5_SOURCE_ID`                                           | 回落 `RD_E2E_G5D_SOURCE_ID`               | B5 冻结/撤权对象；source 漂移模式必须由真实范围控件选中                                                                                        |
| `RD_E2E_G5D_B5_FREEZE_KIND` / `_B5_FREEZE_REVISION`                 | `note_version` / 无                       | B5 `freeze_version` 的目标与 revision                                                                                                          |
| `RD_E2E_AUTH_TOKEN` / `_FILE` / `_JWT_SECRET`                       | —                                         | 宿主 JWT（沿用既有真实后端配置）                                                                                                               |

## 受限 SSE fixture 与 replay 契约

fixture JSON 要求 `body`（JSON 对象，必填）并允许 `path?`、`headers?`、`idempotency_key?`、`last_event_id?`。
harness 会把它作为真实请求发送到后端（不拦截、不本地拼装响应），并解析返回的 SSE：

- 初始请求：不带 `Last-Event-ID`（除非 fixture 指定 headers）；
- replay 请求：对 `[0, fixture.last_event_id ?? maxEventId, maxEventId]` 去重后逐个设置
  `Last-Event-ID` 再请求，游标 0 与 `maxEventId` 都覆盖；
- 每帧必须是允许类型（`answer`/`usage`/`done`），带非负整数 `event_id` 且序列内严格
  递增；必须恰好包含一个 `done` 帧且为最后一帧；所有非终态帧的 `event_id` 必须大于请求游标；终态 `done` 允许 `event_id <= cursor`
  （游标已到末尾时仅返回 done）；`answer.delta` 为空，`usage` 为受限零哨兵；禁止
  正数与敏感键；
- 每次响应原始 SSE 文本与请求元数据均脱敏落盘为
  `restricted-sse-initial.json` / `restricted-sse-replay-<cursor>.json`。

## 证据目录

每次运行通过唯一 runId 生成
`frontend/e2e/.artifacts/real-backend/g5d/<slug>/<runId>/`（`<slug>` 为 `b1`…`b5`；
已在 `.gitignore` 中），并作为 Playwright attachment 附加。通过/失败都落盘：

```
frontend/e2e/.artifacts/real-backend/g5d/bN/<runId>/
├── http.json              # 浏览器/直连 API 的请求+响应、x-request-id、SSE 原文（脱敏）
├── audit.json             # 全部 /egress-audit 请求/响应（默认与显式 event_types）
├── console.log            # 浏览器 console error/warning/pageerror（脱敏）
├── page.png               # 终态/无 label DOM 截图
├── <label>/page.png       # 多次采样的 label 子目录（如 before/after-reload/before-mutation/after-resume）
├── <label>/dom.txt / .html
├── dom.txt / dom.html     # 截图时刻可见 DOM 文本 / body HTML（脱敏）
├── meta.json              # runId/状态/错误/脱敏统计等元数据
├── steps.json / marks.json
├── lifecycle.json         # snapshot/mutate/restore 记录（脱敏）
├── summary.json           # 用例关键断言、审计增量、step、lifecycle 摘要
└── (B4) restricted-sse-initial.json / restricted-sse-replay-<cursor>.json
         restricted-detail.json / restricted-lookup.json
```

证据中的敏感值统一替换为 `[redacted]`：敏感头/字段、Bearer/JWT、URL 与 JSON 内的
token/draft_token/lookup_token/idempotency_key 等值均脱敏；安全头（如
`x-request-id`、`x-research-*`、`last-event-id`、写作 resume/context 头）保留。
`audit.json` 从 recorder 记录中筛选 `/egress-audit` 请求/响应生成。

## 已知限制 / 注意

- 本分支 UI 仅做 B1–B5 所需适配：受限/未知 usage 不渲染成 `0 in / 0 out`、取消按钮
  （任务列表 queued/running/cancelling）、稳定错误码透出（`data-error-code`）、
  写作恢复拒绝/阻断的错误展示。没有新增审计查看器、批量取消或重试 UI。
- B1 的 `invalidate_consent` 漂移可能在 UI 同意闸门直接阻断（POST 未发出）；此时断言为
  「零请求 + 稳定错误/同意提示、无 job/usage」。`revoke_source` / `freeze_version`
  的零发送同理：若 UI 在提交前阻断，则不产生新的 `/chat` 请求；若请求已到达后端，
  则要求稳定受保护错误（403/409 等）、无新 job、无 usage 计入/新发送，审计不得出现
  `external_completed`。B1 的审计白名单只允许对既有任务的 `external_failed`（`denied`）
  记账；不把「提交前阻断」误报为已发送失败。
- B2/B3 使用 legacy `/research?legacy=1` 的真实 coverage 后台任务路径（`all_selected`
  作用域、`POST /chat` 202 响应、Activity 任务历史 `job-<id>` / `coverage-job-details`）；
  运行环境必须开启 coverage 能力且已选 source 数 ≤ 50、未选 note。B2 的「第二上下文撤权」
  由外部 lifecycle 与后端契约驱动；本轮不运行，spec 仅走「运行中 UI 取消」分支，
  未覆盖第二上下文撤权路径。
- B3 的两种 outcome 由 `RD_E2E_G5D_B3_OUTCOME` 切换，单次运行只跑一种；运行环境需提供
  对应的可控失败上游并分别执行两种取值以覆盖 B3 两条语义。
- B4 的受限会话 fixture 可为 non-bound（assistant `content=null`/空串）或 bound（固定占位
  `内容因资料权限变化不可用` 且 `available=false`）受限会话；若使用 bound 会话，spec
  断言限定占位文本且 `available=false`，不会把占位当真实正文。B4 的 SSE 复放夹具需由
  RDLens 侧提供受限会话/请求上下文；若真实后端的受限流
  路径与 `fixture.path` 不一致，通过环境变量调整，不改 mock 路径。
  B4 默认 `RD_E2E_G5D_B4_CONTRACT_MODE=c05-v1` 要求后端开启 C-05/context-execution；
  若真实环境未开启，需显式设 `RD_E2E_G5D_B4_CONTRACT_MODE=v1`，否则受限 SSE 可能返回 426。
- B5 的 resume 按钮只在同一 compose 会话内 job 处于 failed/cancelled 且持有
  `resumeJobId` 时渲染（页面刷新不恢复该内存态）；按钮带 `data-resume-job-id` 暴露
  `resumeJobId`。当前 spec 仅走「同一 compose 会话内自建基线」这一条可观察路径，不读取
  预置 `resumeJobId`、不支持 preexisting recovery 入口。基线 job 若成功或未进入
  failed/cancelled，B5 会显式失败而不是改用普通 `writing-send`；基线 job id 优先取
  `POST .../writing` 响应体，否则通过 `/jobs` 前后集差解析，并读 job detail 校验
  `failed`/`cancelled` 终态与 usage（合法非负整数或缺失/未知，非数值 usage 拒绝）。
  运行环境需用可控失败的 B5 模型/上游满足此前提。
  `RD_E2E_G5D_B5_MODE=freeze_version` 时：`FREEZE_KIND=note_version` 期望 resume 同步 409
  `note_revision_conflict`（HTTP 400/403/404 即使 body 带该码也失败）；
  `FREEZE_KIND=model_execution_revision` 期望 resume 202 新 job 后 worker 发送前失败
  （零外发、仅 external_failed denied + job.failed）。503
  `note_snapshot_unavailable`/`note_dependency_unavailable` 或可重试环境故障会使 B5 显式
  失败（不计为稳定拒绝，需恢复依赖重跑）。
  `RD_E2E_G5D_B5_MODE=revoke_source` 或 `freeze_version` + `source_version` 时，B5 先经
  真实左栏范围控件 `selectSourceScope` 选中 `RD_E2E_G5D_B5_SOURCE_ID`（缺省回落
  `RD_E2E_G5D_SOURCE_ID`），使 compose 的 `base_scope.source_ids` 绑定同一来源；该来源
  必须真实出现在目标来源列表并可选中，否则显式失败（不伪造 scope）。
  B5 同步 allowlist 按 G5-C/G5-B 契约限定为实际可出现的稳定码：
  - source access：`source_access_restricted` / `selection_source_restricted` /
    `note_access_restricted` / `writing_access_revoked`；
  - version：`selection_version_unavailable` / `scope_selected_version_unavailable` /
    `session_context_changed` / `writing_context_changed`（后两者为 G5-C 409 上下文漂移码）；
  - consent：`consent_required` / `consent_revoked` / `consent_scope_changed` /
    `consent_expired` / `consent_scheme_upgrade_required`；
  - `policy_denied` / `data_egress_disabled` / `egress_category_not_authorized` /
    `task_scope_not_authorized` / `model_disabled` 等非 G5-C consent 码，以及
    `source_unavailable` / `scope_denied` / `content_restricted` / `forbidden` /
    `scope_selected_source_unavailable` / `mind_map_version_unavailable` 等无关可用性码
    不在同步 allowlist 中。
    基线审计等待 `waitForStableAuditEvents` 需要连续 3 次采样结果完全一致（首样本 + 后续 2
    次相同事件身份序列；按排序后的事件身份 key 比较），默认 1 秒轮询，调用方
    `waitForStableAudit` 超时为 45 秒；超时 fail-closed 抛错并记录
    `audit-stability-timeout` 标记，返回后不会再有额外观察窗口（下一句即触发变更，因此服务端
    延迟超过稳定采样时点的基线事件会被判为新增而失败，不能在漂移后才首次落库）。
    晚到基线审计事件按「不在 before 快照 + 绑定基线 job + `created_at <= 服务端时间锚点`（锚点取基线事件最晚 `created_at` 与快照响应服务器时间
    较大者）+ 早于变更请求时刻」窄化识别；锚点缺失时不做晚到分类，全部留在新增集合；
    晚到与新增集合都检查正数及非数值 usage；变更后/不可解析时间事件留在新增集合校验。
- 本轮未跑 preflight/live/真实浏览器，因此报告中的 TC 结果均为静态/单测与类型检查，
  真实用例结果待门禁后填写。
