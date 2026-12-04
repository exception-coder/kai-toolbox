# Forge 业务咨询后端分析 API v1

## 当前合同（1.7.2 / SDK 0.6.2）

新增可选 `externalUserId`：认证 `clientId` + 授权 `tenantId` + 此用户 ID 稳定映射一个 Codex 线程，结果为 1.3，包含 `session` 与 `messageAction`，最多一条回复。固定处理规则每轮走独立开发者指令；只支持 FORGE_FLEX。省略参数保持下面的无状态 1.2 合同。接入、恢复及每日问题归并图解见 [外部用户连续实施答疑](EXTERNAL-USER-SESSIONS.md)。目标实例是否加载需独立验收。

连续模式的 `/analyze-once` 也持久受理任务；超时或断线先按原 requestId 查询，不沿用无状态“可直接重新分析”的恢复方式。同一用户上一轮未结束时返回 EXTERNAL_SESSION_BUSY。未传用户 ID 的请求仍不保留原生历史。

认证方式不变：既有 clientId/clientSecret 换票，tenantId 继续使用原授权企业，无需重新颁发或员工登录。新请求省略 replyMode 即 FORGE_FLEX，也可显式填写；结果 schemaVersion=1.2。

- `businessInstructions`：可选字符串，最多 8000 字符，只描述本次业务输出规则及 businessResult 的期望形状；不能授予工具、身份或资源权限。
- `businessContext`：可选非 null JSON，序列化最多 16000 字符。人工经验、适用系统和条件以 `business-context` / `CALLER_BUSINESS_CONTEXT` 证据进入同次分析，不冒充截图或独立核验事实。
- `result.replyCandidates`：0–8 条，仍为 `{id,text,evidenceIds}`，每条最多 4000 字符、真实非空引用、稳定 `reply-N`。不按固定方向凑数；没有可靠回复时为空，`humanHandoff.recommended=true` 并说明阻塞。
- `result.businessResult`：1.2 必有，按调用方规则生成的 JSON 对象或 null，序列化最多 16000 字符。Forge 不硬编码 ITCS 逻辑，也不验证任意调用方 Schema；接入方校验其必要字段。

```json
{"agentId":"it-support-partner","tenantId":"yoooni","problemId":"IT-3619","conversationId":"IT-3619","requestId":"warehouse-3619-001","title":"新建仓库找不到供应商","description":"ERP 截图显示仓库3619关联厂商为空。","replyMode":"FORGE_FLEX","businessInstructions":"用一句话给出适用的操作建议，businessResult 返回 action 字段。","businessContext":{"system":"ERP","condition":"当前仓库关联厂商为空","manualExperience":"添加对应供应商资料，再建立仓库与供应商关联"}}
```

旧任务、旧请求号和原结果不改写；已有号重试先恢复原任务。改变规则、资料、图片或模式仍为 409，应保存新请求号。显式 `FORGE` 保留 1.1/三条，显式 `CALLER` 保留旧结果。下文三条示例专指显式旧 FORGE 合同，推荐使用上面的新版。上传、隔离、恢复、取消与人工确认发送规则不变。

源码实现和模型替身测试不等于目标站点已加载。部署与真实任务结果须单独回执。

### 阶段观测与真实案例回放

分析服务以 `clientId/requestId/taskId` 关联低敏 JSON 日志，`consult.mode` 区分 ASYNC 与 DIRECT。`Consult backend execution` 汇总包含 `consult.queue.ms`、`consult.evidence.ms`、`consult.images.ms`、`consult.model.ms`、`consult.validation.ms`、`consult.persistence.ms` 和 `consult.total.ms`，阶段未进入时省略对应字段。`consult.total.ms` 为开始执行后的耗时，排队单列。取消请求到执行结束使用 `consult.cancel.wait.ms`，异步任务未知退出仍保持取消中及占槽。`gen_ai.request.model`、`consult.policy.version`、`consult.prompt.sha256`、`consult.rules.sha256` 与 `consult.implementation.sha256` 用于追溯，最后一项是分析 class 指纹，不能代替整个部署制品的提交号或校验值。`consult.input.original.chars` 与 `consult.input.chars` 用于比较去重前后的模型数据量，不包含平台提示词及原图字节。Token 和人工认可率须由真实来源补充。

模型完成、合同校验及保存分别观测，允许出现 `consult.model.status=SUCCEEDED` 而 `consult.validation.status=FAILED`。`consult.input.original.chars` 是同一资料按旧完整 question 方式组装的字符量，可与 `consult.input.chars` 对照，不能当作 Token。`consult.active.count` 是该执行开始时的并行执行快照，登记日志另含当时的未完成任务数。OTel 仍由 `toolbox.observability` 配置决定是否导出，默认关闭时保留低敏摘要日志。可按任务类型及实际配置分组计算 P50/P95，同时统计失败、取消及未完成任务；日志不含完整业务正文、图片、凭据或账号目录。日志与导出可用性需在目标实例单独验证。

Node.js 22+ 可以通过 SDK 自带的 [backend-replay.mjs](examples/backend-replay.mjs) 回放完整外部分析请求。源码目录先执行 `npm run build`，安装包已含 dist。复用服务端 `FORGE_BASE_URL`、`FORGE_CLIENT_ID`、`FORGE_CLIENT_SECRET`，准备一个私有案例文件，命令参数为案例文件和该轮私有输出目录。

```shell
node examples/backend-replay.mjs /private/case.json /private/replay-round-a
```

案例格式如下，input 使用完整 AnalysisInput，引用当前应用的授权企业和项目。每轮对比显式使用新 requestId，恢复同一轮保持案例、图片内容、应用身份和输出目录一致。

补充 reference 或 expected 只更新本轮报告，已有终态结果继续复用。同一输出目录通过 replay.lock 拒绝并发写入，正常退出自动释放。进程异常退出留下锁时，确认锁文件记录的 PID 已退出后删除该锁，再保留原检查点继续恢复。

```json
{
  "input": {
    "agentId": "it-support-partner",
    "tenantId": "company-test",
    "problemId": "IT-3619",
    "conversationId": "IT-3619",
    "requestId": "replay-3619-round-a",
    "title": "仓库供应商关联",
    "description": "更正：供应商资料已存在，仓库关联仍为空。",
    "systemIds": [],
    "replyMode": "FORGE_FLEX"
  },
  "images": [{"path": "warehouse.png", "uploadId": "replay-3619-image-a", "mediaType": "image/png"}],
  "reference": {"answer": "业务人员认可的回复", "reason": "认可依据"},
  "expected": {"latestCorrection": "供应商已存在", "unnecessaryQuestion": "是否创建供应商"}
}
```

images 可省略，本地路径相对案例文件，图片按数组顺序传入。与 input 中既有 attachmentIds/imageRefs 互斥；使用已有引用时仍可通过对应请求字段回放。模型图片映射请使用顺序或摘要关联，报告保留原 uploadId 到实际 attachmentId 的关系。该入口使用目标实例当前模型策略，按响应 policyVersion 和同 taskId 的日志核对实际配置；切换模型须走既有管理员配置流程。

输出目录保存 `checkpoint.json`、`report.json` 和本地原图副本，包含完整业务资料，须使用受控私有目录并保留必要访问权限，避免提交 Git。Windows 目录权限由部署账号的 ACL 管理。控制台仅输出任务及合同检查摘要。报告保存实际输入、原始响应、图片映射、人工参考和检查项，`humanReview=PENDING` 始终需要人工核对，expected 不会自动成为语义评分依据。ITCS 最终展示和人工修改仍由接入方补充。

提交响应未知后再次执行会先按原 requestId 查回，只有明确 TASK_NOT_FOUND 才用原输入原键提交；上传同样复用原检查点。不会自动更换键或重试失败终态。截止后保留在途任务，CLI 退出 2，成功结果及合同检查通过退出 0，失败或合同问题退出 1；人工效果尚未评审不影响通信结果退出码。终态回放直接读回本轮检查点，不重新调用模型。输出目录有独占 `replay.lock`，并发执行会拒绝；若进程被强制终止留下锁，确认其中 PID 已结束且无回放运行后再移除该锁并恢复，不能只按锁年龄判断。

未提供 `externalUserId` 时以本次请求和 `recentContext` 为上下文；`conversationId` 用于调用方关联问题。Forge 可按需使用业务咨询的源码、只读数据库和站点资源。`systemIds` 和 `evidenceRefs` 都可用于提供定向线索。回答规则要求结合当前描述、上下文、报错、业务资料和原图理解诉求，采用有明确先后关系的最新纠正，避免重复索取已提供的信息或无新依据地重复失败操作。业务经验按系统和条件适用，无法消解的证据冲突保留为未知项，必要建议说明具体对象与动作。规则装配及合同测试不证明真实模型回答已达标，仍需用 ITCS 实际请求、原始响应和业务认可答案回放验收。

适用：`yoooni-agent` 的 IT 客服伙伴，及管理员明确授权的其他应用。SDK 版本 `@kai/forge-consult-client@0.5.0`，Node.js 22+；任何后端语言也可按 HTTP 合同调用。机器合同见 [OpenAPI](openapi-backend.yaml)。

面向接入方的执行顺序、环境回执和双方验收见 [完整交接](HANDOFF-YOOONI-AGENT.md)；本文件仍是接口字段与行为的权威正文。

**交付状态：源码与脱敏示例已实现；尚未重启加载、签发实际应用凭据或完成真实模型及跨系统验收。** 没有已验证的测试 Base URL。本机后端配置端口为 18080，不能作为其他项目组可访问地址或已上线证明。管理员须确认实际测试 HTTPS 域名、加载版本和路由可用，再安全交付 `FORGE_BASE_URL`。以下响应是合同示例，不是真实运行回执。

## 能力、分工与限制

固定能力标识 `agentId=it-support-partner`，配置入口为管理员 API `/api/fore-consult/backend-clients`。不是可由应用选择任意源码目录、模型、账号或原生 AI 线程的通用接口。

```text
yoooni-agent：飞书消息入库 → DeepSeek 判断 → 建问题并保存 requestId / 完整输入
    → Forge：应用认证 → 上传原图 → 持久化分析任务 → 多模态分析及实际有用的回复候选 → 校验结果与证据
    → yoooni-agent：保存候选（replyMode=FORGE_FLEX），不做 OCR、不用模板补齐
    → 保存候选、分析任务/结果来源、人工选择及修改 → 人工确认后发送飞书
```

Forge 不发送飞书消息，不修改业务数据。目标引擎复用 `AgentOneShotRunner`，默认模型和账号来自现有业务咨询 `/api/fore-consult/model-policy`，每个任务实际执行前读取并记录配置版本，运行期间固定。

提供 `externalUserId` 时可接续同一应用和企业下的业务用户线程。`conversationId` 仅用于调用方关联。Forge 可结合输入、原图及业务咨询可见系统的只读工具主动查证。平台已绑定站点可用，个人登录与原生桌面权限仍随各自会话。IT 客服 API 即时、异步和连续咨询只读查询可见系统已绑定且可用的 UAT 数据库。没有可用 UAT 绑定时继续用其他证据分析。成功查询提供 SERVER_DATABASE_QUERY 证据并注明 UAT 环境。查不到的事实会说明缺口。

## 管理员申请与安全交付

### 可视化管理

管理员打开 **业务咨询 → 配置 → 外部应用接入 → 管理应用接入凭据**，或直接访问本实例 `/tools/fore-consult/access`。同事本地运行 Forge 时，在其本地实例开通，不连接另一位开发者的电脑，也不共用其他实例的凭据。

页面支持搜索应用/企业/clientId，查看授权范围、状态、到期和最近变更，颁发、轮换/续期及撤销。颁发或轮换后，密钥仅当次显示，可复制/下载包含四个 `FORGE_*` 变量的服务端私有配置；请按接入方实际可访问地址填写 Base URL。遗失密钥需显式轮换，列表不能找回明文。页面颁发使用 UUID `Idempotency-Key` 并保留非敏感草稿及请求标识，刷新后相同申请不重复颁发；已完成的键返回 `409 CREDENTIAL_ALREADY_ISSUED`，应查看现有记录并按需轮换。此请求头为可选扩展，原 API 仍允许为同一应用/企业显式颁发多组独立凭据。

授权管理可在分析开关关闭时先行准备，仍要求现有管理员身份和平台认证开启。分析换票/执行继续受 `FORGE_CONSULT_BACKEND_ENABLED` 控制，页面不写部署开关、不自动重启服务。需要改变企业范围时，撤销后重新颁发；新 clientId 不继承旧任务。首次开通和后续轮换仍可沿用下述 API。

1. 管理员通过现有 Forge 登录取得自己的管理员 Token；应用无需该 Token，更不需要管理员密码。部署设置 `FORGE_CONSULT_BACKEND_ENABLED=true`，保持 `toolbox.auth.enabled=true`；后端加载须按项目规则单独确认重启。
2. 凭据直接使用 Forge 业务咨询可见系统。首次申请可省略 `projectIds`，旧签发请求保留该字段亦可。
3. 管理员 `POST /api/fore-consult/backend-clients`，使用 `Authorization: Bearer <管理员Token>`，JSON 示例：

   ```json
   {"appId":"yoooni-agent","tenantId":"company-test","expiresAt":1800000000000}
   ```

   `expiresAt` 是毫秒时间戳，必须在未来且不超过一年；示例日期需要按实际申请时间替换。返回 `clientId/clientSecret/appId/tenantId/expiresAt/version`；256 位随机 `clientSecret` 只在本次响应提供，数据库只保存摘要。响应 `Cache-Control: no-store`。保存管理员申请单和 clientId，凭据走密码管理器或现有 Secret 管理，不发到群、飞书正文、源码或日志。
4. 应用后端配置 `FORGE_BASE_URL`、`FORGE_CLIENT_ID`、`FORGE_CLIENT_SECRET`、`FORGE_TENANT_ID`；密钥由 Secret 管理注入，不需凭据文件。身份与中台目录服务的凭据不同。
5. 轮换：管理员 `POST /api/fore-consult/backend-clients/{clientId}/rotate`，仅返回一次新 secret；可附 JSON `{"expiresAt":新的毫秒时间戳}` 续期未撤销的授权（包括已到期授权，仍限未来一年以内），保留企业和任务归属。旧 secret 和旧短期票据立即失效；更新应用 Secret，SDK 调用 `resetAuthentication()` 后重新换票。原任务仍属于相同 clientId。撤销使用 `POST .../{clientId}/revoke`，不可用旧凭据重新启用；重新授权需另建凭据。

Base URL 须为站点根，例如 `https://forge-test.example.com`（占位，非真实地址）。反向代理必须使用 TLS 并保留 Authorization。此 HTTP 后端调用不需要浏览器 CORS/WSS 配置。宿主默认 JWT whitelist 已精确包含 `/api/fore-consult/v1/token`、`/api/fore-consult/v1/analysis-tasks` 及其子路由，以及 `/api/fore-consult/v1/attachments` 及子路由；这些接口始终独立验证应用凭据，不是匿名开放。部署如覆盖 whitelist 或给整个咨询路径配置 ADMIN-only，须精确恢复专用路由的应用认证，不得放开其余接口。

管理员元数据接口：`GET /api/fore-consult/backend-clients?q=...`，返回 `{enabled,clients,projects,truncated}`，最多 200 条并支持按应用、企业或 clientId 搜索（最多 100 字符）。clients 只含 clientId、appId、tenantId、projectIds、version、status（ACTIVE/EXPIRED/REVOKED）、expiresAt、changedBy、changedAt、inheritsConsultProjects；projects 为业务咨询可见的 `{id,name}`，不返回路径。无 secret、摘要或票据。响应 no-store，普通用户和应用票据均拒绝，最近变更不是完整审计历史。管理与分析开关分别反映实际启动配置，页面入口准备不代表已部署或真实模型联调完成。

## 认证

`POST /api/fore-consult/v1/token`，`Content-Type: application/x-www-form-urlencoded`，表单 `grant_type=client_credentials`，头 `Authorization: Basic base64(clientId:clientSecret)`。不要把凭据放 URL。

```json
{"access_token":"fct_<43位随机值>","token_type":"Bearer","expires_in":900,"scope":"consult:analyze consult:read consult:cancel consult:attachments"}
```

最长有效 900 秒，且不晚于应用凭据到期，无 Refresh Token。之后业务请求只用 `Authorization: Bearer <access_token>`，不再发送 secret。票据每次使用都核验到期、凭据版本和撤销状态；它不具备平台用户、开发会话或其他工具权限。原用户 WSS Token 不能用于本 API。

## HTTP 合同

| 方法与路径 | 成功响应 | 含义 |
|---|---|---|
| `POST /api/fore-consult/v1/attachments?uploadId=...` | 200，Image | 原图字节上传或幂等复用 |
| `GET /api/fore-consult/v1/attachments?uploadId=...` | 200，Image | 未知上传结果恢复 |
| `GET /api/fore-consult/v1/attachments/{attachmentId}` | 200，Image | 当前凭据的图片元数据，不下载字节 |
| `POST /api/fore-consult/v1/analysis-tasks` | 202，Task | 登记或复用原任务，`Location` 给查询路径，`Retry-After: 2` |
| `GET /api/fore-consult/v1/analysis-tasks/{taskId}` | 200，Task | 查询当前状态和已校验结果 |
| `GET /api/fore-consult/v1/analysis-tasks?requestId=...` | 200，Task | 提交超时后用原 requestId 恢复；不列举其他任务 |
| `POST /api/fore-consult/v1/analysis-tasks/{taskId}/cancel` | 202，Task | 请求取消；仅 CANCELLED/TIMED_OUT 等终态表示该任务执行已返回 |

首版不提供回调；使用 GET 轮询，建议 2–3 秒一次。终态不是一律成功。`SUCCEEDED/NEEDS_INFORMATION` 携带 `result`；`FAILED/CANCELLED/TIMED_OUT/INTERRUPTED` 没有成功分析。`CANCEL_REQUESTED` 不能当作已停止。

图片任务另含持久化 `attachmentIds`，失败时也保留引用。Task 公共字段：`taskId/requestId/problemId/conversationId/status/result/error/createdAt/startedAt/finishedAt/policyVersion`。时间为毫秒时间戳；尚未开始/结束/选择配置时对应字段为 null。错误为 `code/message/retryable`；接口错误另含脱敏 `traceId`。

### 请求结构

JSON 不接受未知字段。请求体最多 192KiB，解析后最多 100000 字符。项目与企业授权在执行前再次核验。

| 字段 | 必填、类型与限制 |
|---|---|
| `agentId` | 无状态模式必填，固定 `it-support-partner`；连续模式可省略，由服务端提供 |
| `tenantId` | 必填，与服务凭据绑定企业完全一致 |
| `problemId` | 无状态模式必填，连续模式可省略。1–100 位英文字母、数字及 `_.:-` |
| `conversationId` | 无状态模式必填，连续模式可省略。支持汉字、英文字母、数字及 `_.:-`，长度 1–100 个 Unicode 码点，例如 `itcs-feishu-曾红玲-a83f`。任务响应原样返回，省略时返回 null。此字段用于业务追溯，续接仍由 `externalUserId` 决定 |
| `requestId` | 必填，8–100 位字母数字及 `_ -`；发送前持久化 |
| `title` | 无状态模式必填，连续模式可省略；填写时非空，最多 200 字符 |
| `description` | 必填，非空，最多 12000 字符 |
| `recentContext` | 可选，最多 10 条，每条非空、最多 2000 字符 |
| `classification` | 可选 `{decision,reason}`，decision 为 `IT/NOT_IT/UNKNOWN`，reason 非空、最多 2000 字符；仅作为待核实输入 |
| `systemIds` | 可选，最多 8 个不重复且业务咨询可见的 ProjectCatalog 稳定 ID；单 ID 同 tenantId 格式 |
| `errorText` | 可选，最多 12000 字符 |
| `attachmentIds` | 可选，最多 5 个不重复的不透明上传图片 ID，合计 20MiB；不能混用员工 SDK 附件 ID |
| `replyMode` | 可选 `CALLER/FORGE`；省略为旧 CALLER 行为，FORGE 要求直接返回恰好三条候选 |
| `attachmentTexts` | 可选，最多 5 项 `{id,name,text}`；id 同 problemId 格式，名称最多 200、提取文字最多 12000，均非空；是调用方提供的文字，不等于 Forge 读取过原附件 |
| `evidenceRefs` | 可选，最多 8 项 `{projectId,path,startLine,endLine}`；项目须在 systemIds；相对路径最多 300 字符，UTF-8 非敏感源码/文档，每段最多 120 行/8000 字符，文件最多 500KiB；全部证据最多 80000 字符 |

源码引用只支持 `.java/.ts/.tsx/.js/.jsx/.vue/.md/.txt/.sql`。拒绝隐藏目录、配置/凭据目录和敏感文件名，不接受 `..`、绝对路径、外部 URL 或越界软链接。GBK 文件请由应用提取文字，不能声称已自动正确解码。已绑定的咨询资源由 Forge 使用，应用无需发送数据库凭据、用户密码或模型密钥。

### 完整脱敏请求

```json
{
  "agentId":"it-support-partner",
  "tenantId":"company-test",
  "problemId":"IT-20261101-001",
  "conversationId":"feishu-thread-001",
  "requestId":"it-20261101-001-analysis-1",
  "title":"标签打印没有反应",
  "description":"用户反馈点击标签打印后没有反应，暂未确认其他用户是否受影响。",
  "recentContext":["用户表示昨天可以正常打印，尚未提供浏览器报错。"],
  "classification":{"decision":"IT","reason":"业务系统打印功能异常"},
  "systemIds":[],
  "errorText":"",
  "attachmentTexts":[{"id":"image-001","name":"打印页面截图","text":"页面中可见标签打印按钮，截图没有显示报错弹窗。"}],
  "evidenceRefs":[]
}
```

登记响应示例：

```json
{"taskId":"3b61e656-0941-4392-9d97-9f6becb08972","requestId":"it-20261101-001-analysis-1","problemId":"IT-20261101-001","conversationId":"feishu-thread-001","status":"QUEUED","result":null,"error":null,"createdAt":1793536000000,"startedAt":null,"finishedAt":null,"policyVersion":null}
```

查询返回分析成功但需补信息的示例（`NEEDS_INFORMATION`）；当证据足以给出建议且 missingInformation 为空时为 `SUCCEEDED`，并不意味着建议已经执行：

```json
{
  "taskId":"3b61e656-0941-4392-9d97-9f6becb08972",
  "requestId":"it-20261101-001-analysis-1",
  "problemId":"IT-20261101-001","conversationId":"feishu-thread-001",
  "status":"NEEDS_INFORMATION",
  "result":{
    "schemaVersion":"1.0","understanding":"用户报告标签打印无反应，需要先核实影响范围和现场报错。",
    "category":"PRINTING",
    "facts":[{"text":"调用方报告点击标签打印没有反应。","evidenceIds":["input"]}],
    "possibleCauses":[{"description":"可能是打印组件或浏览器环境问题，尚未核实。","confidence":"POSSIBLE","evidenceIds":[]}],
    "recommendations":["先确认其他同事是否也无法打印，并记录点击后的提示。"],
    "missingInformation":["同一电脑其他页面能否打印？"],
    "unknowns":["尚未确认运行环境。"],
    "evidenceLimitations":"未独立核验系统源码、运行环境或数据库；调用方资料不代表系统事实已确认。",
    "humanHandoff":{"recommended":true,"reason":"需 IT 同事核实现场环境。"},
    "evidence":[
      {"id":"input","kind":"CALLER_DESCRIPTION","source":"IT-20261101-001","text":"标签打印没有反应\n用户反馈点击标签打印后没有反应，暂未确认其他用户是否受影响。\n调用方近期上下文：\n用户表示昨天可以正常打印，尚未提供浏览器报错。\n调用方分类：IT；理由：业务系统打印功能异常"},
      {"id":"attachment-1","kind":"CALLER_ATTACHMENT_TEXT","source":"image-001","text":"页面中可见标签打印按钮，截图没有显示报错弹窗。"}
    ],
    "replyCandidatesGeneratedBy":"CALLER"
  },
  "error":null,"createdAt":1793536000000,"startedAt":1793536001000,"finishedAt":1793536010000,"policyVersion":4
}
```

结果的分类枚举：`ACCESS/PRINTING/DATA/WORKFLOW/INTEGRATION/OTHER/UNKNOWN`。facts、possibleCauses、recommendations、missingInformation、unknowns 均最多 8 项；文字单项最多 2000 字符。事实须引用非空 evidenceIds；`SUPPORTED` 原因同样须引用有效 ID，`POSSIBLE` 可无引用。服务端注入 evidence 和 evidenceLimitations（实际证据覆盖边界），不接受模型编造引用，也不删除模型给出的未知项；这项结构校验不能替代人工对因果结论的复核。

### 错误与恢复

| 状态／错误码 | 动作 |
|---|---|
| 400 `INVALID_REQUEST` | 修正字段、长度或不支持的执行配置；不盲重试 |
| 401 `INVALID_CLIENT_TOKEN` | 检查应用凭据、有效期与轮换；不改用管理员 Token |
| 403 `TENANT_NOT_ALLOWED/PROJECT_NOT_ALLOWED` | 核对已批准范围，不自动扩大 |
| 404 `TASK_NOT_FOUND` | 不存在或不属于该 clientId；不泄漏其他企业任务 |
| 409 `IDEMPOTENCY_CONFLICT` | 同键内容不一致；查原任务，不覆盖原问题 |
| 413 `PAYLOAD_TOO_LARGE` | 缩小输入 |
| 429 `RATE_LIMITED/TASK_LIMITED` | 遵循 Retry-After；保留原键与输入 |
| 503 `INTEGRATION_DISABLED` | 管理员确认部署和开关 |
| 任务 FAILED `INVALID_ANALYSIS_OUTPUT` | 原问题保留；没有合格结果，不伪造候选 |
| 任务 TIMED_OUT `ANALYSIS_TIMEOUT` | 该次执行超时；人工或应用规则显式创建新 requestId 重试并关联原任务 |
| 任务 INTERRUPTED `EXECUTION_INTERRUPTED` | 服务重启期间中断，未自动重放 |

认证失败响应（脱敏示例）：

```json
{"code":"INVALID_CLIENT_TOKEN","message":"应用凭据或票据无效、已过期或已撤销","retryable":false,"traceId":"ee2f89c4-845e-40d5-a8b1-8834b8f089f2"}
```

超时终态中的 error 示例：

```json
{"code":"ANALYSIS_TIMEOUT","message":"分析超时，问题已保留；重试须使用新 requestId","retryable":true}
```

HTTP 超时与任务执行超时不同：网络断开时先 `GET ?requestId=原键`；也可显式以**原键和完全相同内容**重试登记。SDK 不自动重发问题。接口 `retryable=true` 不授权改变幂等键自动重复执行。首次 GET 未发现原任务仍可能与未完成提交竞争，保留同键重试即可。

认证全局最多 120 次/分钟，业务接口每 clientId 最多 120 次/分钟；单 clientId 最多 8 个未完成任务，全局最多 64 个、同时运行最多 2 个。默认执行上限 180 秒，可由管理员设置 `FORGE_CONSULT_BACKEND_TIMEOUT_MS`（1000–600000）。SDK HTTP 超时默认 15 秒，只限制一次 HTTP 请求，不会取消任务。

Forge 日志中，`consult_api_call` 每条对应一次计入限流窗口的放行请求，包含固定操作名、脱敏的凭据引用（clientId 的 SHA-256 前 16 位）、窗口起点、总计数和该操作计数。换票先计入全局窗口，日志标记为 `global`。放行表示通过限流检查，后面的业务处理仍可能失败。

`consult_api_limit` 记录被拒的操作和原因。 `TOKEN_WINDOW` 是全局换票超额，`CLIENT_WINDOW` 是单凭据业务超额，`CLIENT_WINDOW_CAPACITY` 是活跃凭据窗口容量已满。前两者同时记录截至该次拒绝的各操作计数，含已拒请求。429 响应的 `details` 返回原因和计数，原错误码和重试头兼容。日志不记录请求参数、正文或凭据。

取消排队任务直接 CANCELLED；运行任务先 CANCEL_REQUESTED，执行器返回后才置 CANCELLED/TIMED_OUT。若引擎不能确认退出，保留取消中状态且不释放并发名额。服务启动将原 RUNNING/CANCEL_REQUESTED 标为 INTERRUPTED，QUEUED 可继续；一期仅支持单个 Forge 实例，不支持多实例共库消费。

## 原图输入与三条候选（API 合同 1.1.0 / SDK 0.4.0）

URL 仍为 `/api/fore-consult/v1`。纯文字旧请求不改字段，仍返回 `schemaVersion=1.0`、`replyCandidatesGeneratedBy=CALLER`，也不添加模板候选。需要原图时增加 `attachmentIds`；新任务默认 `replyMode: "FORGE_FLEX"`，结果版本为 `1.2`，按需返回 0–8 条回复。旧任务原样保留，显式 CALLER/FORGE 继续可用；旧版服务端不支持新字段，会明确 400，接入方须加载匹配版本，不能删除图片后静默重试。

### 上传与恢复

`POST /api/fore-consult/v1/attachments?uploadId=<已持久化上传键>`，应用 Bearer，Content-Type 为 `image/png` 或 `image/jpeg`，body 为原始字节，**不是 multipart/JSON/base64 字符串**。`uploadId` 与 requestId 格式相同，8–100 位字母数字、短横线或下划线；它独立于分析 requestId。返回 200、no-store、Location 与 Image：

```json
{"attachmentId":"img_11111111-1111-4111-8111-111111111111","uploadId":"it-image-001","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","mediaType":"image/png","size":12345,"width":1280,"height":720,"createdAt":1793600000000,"expiresAt":1793686400000}
```

单张 1 字节至 5MiB，边长最多 10000、总像素最多 2000 万；最多 5 张、合计 20MiB/任务。首版仅支持静态 PNG/JPEG，JDK ImageIO 校验格式、尺寸和解码，拒绝损坏/类型伪装/动画 PNG，不支持 WebP/GIF/SVG/PDF/视频；请在上传前导出静态 PNG/JPEG，而非先 OCR。图片不会发布公开 URL，不访问调用方磁盘、不需要飞书 Secret。元数据响应没有图片字节和内部路径。

归属是可信 clientId 及其不可变企业，不能用请求字段改归属。同 clientId+uploadId、同原字节 SHA-256 和 MIME 返回原 ID；改字节或 MIME 为 409 `UPLOAD_IDEMPOTENCY_CONFLICT`。上传超时先 `GET /attachments?uploadId=原键`；404 仍可能与原上传竞争，只能原键原字节重试，SDK 不自动重发。换票和轮换保持 clientId，不影响归属；重新签发的新 clientId 不继承。

原图上传后有效24小时，重复上传不延长。新任务接收与续期原子提交，至少保留至准入后48小时；单张最长生命周期为上传后7天，无法保证完整窗口时返回410 `ATTACHMENT_RETENTION_LIMIT`，需新uploadId上传。既有requestId恢复不续期、不重放；48小时内可用原图片显式提交恢复任务。超过窗口或已清空则返回410 `ATTACHMENT_EXPIRED`。任务结果不依赖图片存活。上线前的旧任务不自动迁移保留窗口，需核对图片回执的expiresAt。

有效图片默认256MiB/凭据、1GiB/实例，数量2000/凭据、10000/实例；仅元数据独立保留最多30天及2000/凭据、10000/实例，超过时清理最旧元数据，不挤占有效图片额度。元数据淘汰可能早于30天，不得重新使用历史uploadId。超额仍返回429 `IMAGE_QUOTA_EXCEEDED`，新增 `details: {reason,used,limit,incoming}`；reason分别为APP_BYTES、GLOBAL_BYTES、APP_COUNT、GLOBAL_COUNT。先复用回执或核对配额，禁止每5秒盲重传图片。

### 外部截图查证（待部署和真实回放）

Forge 服务端配置 `toolbox.fore-consult.backend.screenshot-source-client-ids`，填写允许自动查证的 Client ID，多个用逗号分隔，默认空。该配置只控制图片的额外预定位步骤，常规模型查证直接使用业务咨询工具。同步和异步原图分析均支持，现有请求和结果格式保持兼容。ITCS 可提供已知控件（`fieldLabel` 或 `controlLabel`）、页面标题（`pageTitle`）、菜单（`menuName`）或 `errorText`。提供 `systemIds` 可缩小查找范围，未提供时按业务咨询可见系统排序查找。无需提交源码引用或仓库凭据。

仅询问截图可见状态时，直接进入原图分析。规则类问题先使用已有页面名称、报错或问题中引用的控件原文。两条独立线索在同一源码片段命中时可省去额外的图片识别。自动检索优先按 UTF-8 读取，校验失败时仅接受含精确汉字线索匹配的 GBK/GB18030 源码。候选源码原文及路径保留在 Forge，结果只提供 `SERVER_SCREENSHOT_SOURCE` 证据标记。未找到或超过预算时，按已有证据返回。图片状态和源码规则可以支持不同层次的结论，当前单据状态与权限仍需其他可核验证据。真实 ITCS 质量与耗时待回放。

### ITCS 原图按引用分析（源码能力，待联调）

ITCS 优先调用 `POST /api/fore-consult/v1/analyze-once` 或 SDK 的 `analyzeOnce(input)`。请求沿用分析字段，可传 `imageRefs`，响应为 `{requestId, result}`。Forge 在同一次请求完成分析，无任务登记、结果存档或图片上传。ITCS 负责保存输入和结果，并在自己的任务流程控制重试。重复发送相同 requestId 会重新计算，调用方应避免并发重发。SDK 默认等待 195 秒，目标代理的响应超时须覆盖 Forge 分析超时。原异步任务仍供已接入的调用方使用。

ITCS 在原有分析任务请求传入 `imageRefs: [{id, sha256, mediaType}]`，省略 `attachmentIds`。ID 仅允许 1–100 位字母、数字、下划线和连字符，摘要使用原字节的小写 SHA-256。支持最多 5 张 PNG/JPEG，单张 5 MiB、合计 20 MiB。分析结果中的图片证据使用 `external-<id>`。

由管理员配置 `toolbox.fore-consult.backend.image-source.endpoint`（以斜杠结尾的 HTTPS 目录）、`client-id`（现有 Forge 应用凭据 ID）和 `token`（保存在服务端私有配置中的 ITCS 只读访问票据，以上两项使用同一配置前缀）。ITCS 在该目录下提供 `GET <id>`，验证票据和图片归属，返回准确 Content-Type 及原始字节。Forge 禁止跟随重定向，执行时验证来源身份、大小、摘要和实际图片格式。

此路径只在分析执行时读取，Forge 数据库只保存引用、图片元数据和分析结果，原图不进入附件表或上传配额。即时与独立分析的临时图片在执行后清理。外部用户连续咨询将图片随原生 image 输入传给 Codex，其历史副本由 Codex 线程保留，独立于 Forge 附件保留期。Forge 不额外写入原图副本。ITCS 须在排队及重试期间保留原图。同一 requestId 查询原任务，终态失败须使用新 requestId 重试。真实 ITCS 接口及生产接线待联调。

标准带图请求向 App Server 提交当轮结果 Schema，要求对每张本轮图片返回 attachmentId、readable 和 observation。自定义 businessInstructions 的任意业务对象沿用现有校验，纯文字轮无需图片字段。同轮图片 ID 的旧别名 id 可以归一；缺少 ID 或观察时仍返回明确字段，不自动重跑旧任务。

### 图片复用、配置与诊断（源码能力，待部署）

`GET /api/fore-consult/v1/attachments/reusable?sha256=<摘要>&mediaType=image%2Fpng&minValiditySeconds=600`：按当前clientId、内容摘要、媒体类型和剩余有效期返回既有回执，默认600秒，允许0–86400秒。未命中404，不续期、不新增上传别名。不同clientId不共享；并发不同uploadId查空仍可能重复存储。

SDK的`uploadOrReuseImage(uploadId, bytes, mediaType)`先按原uploadId恢复并核对内容，再查摘要，只有确定404才上传一次；超时、认证失败、配额不足及过期不自动重试。持久化实际返回的attachmentId/uploadId/sha256/mediaType/expiresAt，不假定返回uploadId等于本次拟用值。ITCS应在正式上传入口调用此方法或实现同等HTTP顺序；本仓SDK与示例更新不等于ITCS生产流程已经接入。

配置沿用Spring属性或现有部署配置，前缀`toolbox.fore-consult.backend.images.`，启动后生效：

| 后缀 | 默认值 | 含义 |
|---|---:|---|
| app-bytes / global-bytes | 268435456 / 1073741824 | 有效内容字节上限 |
| app-count / global-count | 2000 / 10000 | 有效图片数量 |
| app-metadata-count / global-metadata-count | 2000 / 10000 | 仅元数据记录保留上限 |
| task-retention-hours | 48 | 每次新任务准入保障窗口 |
| max-lifetime-days | 7 | 图片最长生命周期 |

上述容量是可配置初值，尚未以ITCS运行用量定容。请求限制仍为5MiB/张、5张及20MiB/任务。

管理员 `GET /api/fore-consult/backend-clients/image-storage?clientId=<应用凭据ID>` 返回global、可选application及storage：有效数量/字节、过期数量/残留字节、仅元数据数量、近24小时上传数量/字节、同应用相同摘要及类型的多余副本数量/字节、查询耗时、最近清理执行状态。expiredCount包含过期元数据，与metadataCount有交集。近24小时上传是当前保留记录统计，不包含已淘汰元数据及未上传的复用请求，不是完整流量审计。

storage单列SQLite已分配/可复用空间、可选附件表体积、数据库/WAL文件体积及磁盘余量；dbstat缺失时attachmentTableBytes为空并标明状态。附件表体积不含索引；SQLite空闲页可能供后续复用而不缩小文件。诊断不执行VACUUM、checkpoint或扩容，也不返回图片、凭据或文件路径。应用票据不能调用管理员接口。清理每分钟执行，NOT_RUN/FAILED/OK分别表示当前进程未执行、最近失败或成功；只有实时结果才能证明目标实例已加载。

跨 clientId/企业查元数据或任务引用都为 404 `ATTACHMENT_NOT_FOUND`。任务摘要包含原图 ID 顺序、文字和 replyMode；任何更改均 409 `IDEMPOTENCY_CONFLICT`。原图 ID 对应内容不可修改。附件文字字段仍兼容，但不是读取原图的证据。

### 原图执行边界

复用平台业务默认 Codex 模型及账号。运行前根据该账号的 `models_cache.json` 精确模型 `input_modalities` 是否含 `image` 检查；缓存缺失、元数据未知或不支持时任务 FAILED `IMAGE_MODEL_UNSUPPORTED`。需要管理员在本实例核对模型目录、账号和支持图片的模型，不能按模型名字假定支持。

原始字节通过受管多模态接口交给现有 Sidecar/SDK，Codex 使用 `local_image`；没有 OCR 替代或文件名代替图像。分析回执不回传原图字节。观察条数与输入一致且只有一个附件待匹配时，Forge 自动补齐缺失的附件标识；多图不按下标猜测。图片观察正文缺失或为空时，Forge 会标注模型未提供正文，并在证据限制中说明，保留其余通过校验的结果。模型必须逐图给出 `imageObservations`；无法读取为 FAILED `IMAGE_NOT_READABLE`，回执缺失/重复/伪造为 `INVALID_ANALYSIS_OUTPUT`，不公布完整成功。图太小、旋转、模糊及模型本身能力会影响准确性；传图和回执不保证每个像素判断正确。结果 `imageInputs` 是服务端注入的实际输入元数据，`evidence` 新类型 `CALLER_IMAGE` 使用真实 attachmentId。原图文字不授予工具或改变指令。

### FORGE 候选合同与脱敏调用

```js
const original = await forge.uploadImage(savedUploadId, originalImageBytes, 'image/png');
// 先将附件 ID 与完整问题输入保存，再提交。提交未知时用同 requestId 查回。
const receipt = await forge.submit({
  agentId: 'it-support-partner', tenantId: process.env.FORGE_TENANT_ID,
  problemId: 'IT-001', conversationId: 'thread-001', requestId: savedAnalysisRequestId,
  title: '标签打印异常', description: '点击打印没有反应，原图中可见当前页面。',
  attachmentIds: [original.attachmentId], replyMode: 'FORGE_FLEX',
});
const current = await forge.get(receipt.taskId); // 若仍在执行，按正常间隔继续查询
```

完整可运行 [backend.mjs](examples/backend.mjs) 默认启用 FORGE_FLEX；可选 `IT_IMAGE_PATH` 仅由接入方本地读取，另需已持久化 `IT_UPLOAD_ID` 和 `IT_IMAGE_TYPE=image/png`（或 image/jpeg）。示例没有数据库持久化实现，不可替代接入方先保存请求的职责。

完整脱敏的上传元数据、任务请求与图文终态响应见 [backend-image-task.json](examples/backend-image-task.json)。它是合同示例，不是真实 taskId 或模型验收记录；须使用本实例实际上传的附件 ID。

FORGE 模式在原结构化分析旁增加：

```json
{
  "schemaVersion":"1.1",
  "replyCandidatesGeneratedBy":"FORGE",
  "replyCandidates":[
    {"id":"reply-1","text":"已看到您反馈的打印问题。请先确认其他同事是否也有相同情况，便于判断影响范围。","evidenceIds":["input"]},
    {"id":"reply-2","text":"目前还不能确定打印失败的原因，建议先查看页面有没有报错，再一起排查。","evidenceIds":["input"]},
    {"id":"reply-3","text":"为了继续判断，请补充点击打印后的提示，或者发一张清晰的报错截图。","evidenceIds":["input"]}
  ]
}
```

上例是结果扩展字段示例，完整 result 仍包含 understanding/category/facts/possibleCauses/recommendations/missingInformation/unknowns/humanHandoff/evidence/evidenceLimitations。原图任务另含 `imageInputs: [Image]` 和 `imageObservations: [{attachmentId,readable:true,observation}]`。

显式旧 FORGE 模式的候选恰好三条，正文非空且最多 4000 字符，依据为真实 evidence ID；服务端按生成顺序赋稳定 `reply-1/2/3` 并保存结果，重复查询不会重新生成。三条共用事实、不互相矛盾，信息不足给追问，不把建议说成已修复。装配项目说人话 Skill 和输出约束，检查可识别 SQL/凭据/路径/日志；结构和模式检查无法独立证明语义完全正确，仍需人工选择、修改并确认。候选不合格整次 FAILED，不退成 CALLER、不补模板。yoooni-agent 保存 candidateId、原候选及依据、人工修改、任务来源；不再调用 DeepSeek 为本次 FORGE 结果二次生成三条。DeepSeek 的前置 IT 分类仍可保留。Forge 从不调用飞书发送或业务修改。

新增错误：404 ATTACHMENT_NOT_FOUND、409 UPLOAD_IDEMPOTENCY_CONFLICT、410 ATTACHMENT_EXPIRED、413 IMAGE_TOO_LARGE/IMAGES_TOO_LARGE/IMAGE_DIMENSIONS_EXCEEDED、415 IMAGE_FORMAT_UNSUPPORTED、422 IMAGE_NOT_READABLE、429 IMAGE_QUOTA_EXCEEDED。任务执行后的图片错误体现在任务 error，同步上传/准入错误使用 HTTP；已有任务失败须显式新 requestId 重试，上传失败另按 uploadId 恢复，不能混淆。

## 调用与联调

安装 `kai-forge-consult-client-0.4.0.tgz` 后运行 [backend.mjs](examples/backend.mjs)。环境变量由本应用 Secret 管理及已持久化问题提供；`IT_REQUEST_ID` 不要每次进程重启随机生成。示例不会发送飞书消息。

```js
import { ForgeConsultBackendClient } from '@kai/forge-consult-client/backend';
const forge = new ForgeConsultBackendClient({
  baseUrl: process.env.FORGE_BASE_URL,
  clientId: process.env.FORGE_CLIENT_ID,
  getClientSecret: () => process.env.FORGE_CLIENT_SECRET,
});
// input 使用上文完整请求；先保存在本应用数据库再提交。
const receipt = await forge.submit(input);
const task = await forge.get(receipt.taskId);
```

联调须验证：真实测试问题完成认证、指定能力、分析与依据、有效候选、人工编辑保存与重开读取来源；重复请求只建一个任务；不同应用/企业不能查询或取消；失败保留问题与草稿；未经人工确认不发飞书。Forge 测试不能代替 yoooni-agent 的候选来源、选择记录和发送队列验收。

## 实现定位与资料维护

Forge 代码：`tools/tool-fore-consult/.../backend/`；SDK：`src/backend.ts`。首次启用由自动 schema 创建应用、票据、任务及 `consult_analysis_attachment` 原图表。**DDL 未核验**：本次原图及既有应用/任务表未命中 DDL 知识基线，字段来自仓库 schema，不宣称已核验运行库；无需手工执行 SQL。既有用户 SDK 的附件/会话 ID 与本 API 的任务 ID 不互换。

参考：[OAuth Client Credentials](https://www.rfc-editor.org/rfc/rfc6749#section-4.4)、[HTTP 202](https://www.rfc-editor.org/rfc/rfc9110#section-15.3.3)、[OWASP 企业隔离](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)。源码测试与部署、实际模型、跨应用流程分别记录在 Forge 仓库的 `openspec/changes/consult-backend-analysis/tasks.md`及 `openspec/changes/consult-backend-images/tasks.md`（仓库维护记录，不是安装包内文件）。
连续答疑（schemaVersion 1.3）的图片观察为可选补充。Forge 保留实际输入的 imageInputs，只返回能关联到本轮附件的标准 imageObservations；缺失或无法读取时在 evidenceLimitations 标注，业务结果照常独立校验。
### ERP 生产日志

咨询服务配置 ERP 日志资源后，SDK 可照常提交问题。排查生产页面报错、提交失败或状态异常时，Forge 会按需从原问题、截图和历史提取北京时间日期及单号、请求 ID 或报错关键词，主动查看日志。服务只读搜索对应日文件末尾最大 2 MiB，按关键词返回最多三处命中和前后三行，不按日志级别过滤。答复可引用 `SERVER_ERP_LOG`，并说明覆盖范围。无命中只表示已扫描范围内没有匹配。

部署方通过服务端机密配置设置 Spring 属性 `forge.consult.erp-logs.password`、`forge.consult.erp-logs.known-hosts` 和 `forge.consult.erp-logs.project-id`。主机公钥文件使用已核验的 `[wftp.wyoooni.net]:2322` 条目，项目 ID 使用资源已绑定的 ERP 项目标识。只有 SDK 本轮的授权范围包含该项目时方可读日志。

## 执行计划登记与只读交接

Forge 在咨询查证后判断是否存在明确的开发事项。`result.executionPlan` 出现时，对应计划已登记到 Forge 自身的 SQLite。`BUG_FIX` 记录已核实的行为偏差，`ENHANCEMENT` 记录明确的业务改进目标。操作答疑、缺权限和证据不足等情况只处理咨询。无效计划或登记失败时仍可返回正常业务结果。ITCS 外发消息沿用 `replyCandidates`，执行计划用于内部交接。

从运行实例实际使用的 Forge SQLite 以只读方式查询以下两张表。应用业务库和 Oracle UAT 不承载这份登记。默认 SQLite 路径为 `${user.home}/.kai-toolbox/toolbox.db`，以运行实例配置为准。只向有权限的开发人员提供查询结果，运行数据库文件包含其他应用配置。

| 表 | 用途 |
| --- | --- |
| `consult_execution_plan` | 每项计划一条。`plan_type`、`title`、`owner_name` 可直接筛选，`description_json` 含场景、现状、预期、核验步骤和验收标准，`plan_json` 含内部定位资料。 |
| `consult_execution_plan_report` | 每个请求一条关联记录。按 `plan_id` 关联，保留任务、会话和该次证据 ID。 |

```sql
SELECT plan_id, project_id, plan_type, title, owner_name, description_json,
       datetime(last_reported_at / 1000, 'unixepoch') AS last_reported_at_utc
FROM consult_execution_plan
ORDER BY last_reported_at DESC
LIMIT 100;
```

同一应用及租户下的 `requestId` 重试只登记一次。不同请求命中同一项目、类型和问题标识时共享计划 ID。Forge 提供近期问题标识给模型用于归并同义表述，唯一约束处理同键并发。表达差异很大的报告仍可能生成不同标识。负责人取代码归属且须唯一匹配启用的 Forge 用户，空值表示待分派。标准 SDK 调用保留现有源码可见范围，内部数据库存储完整的定位资料和负责人。已有任务不会自动回填计划。
