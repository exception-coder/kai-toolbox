# 业务系统咨询（Fore Consult）

Agent 管理教学案例见 [订单草稿教学 Agent](TEACHING.md)，包含六个配置与运行维度及演示步骤。

项目组外部调用见 [Forge Consult Client 接入与安装](../../sdk/forge-consult-client/README.md)，架构见 [draw.io 源图](../../docs/diagrams/forge-consult-client.drawio)。新 SDK 使用业务咨询适配入口，不直接开放内部开发命令；默认关闭、待加载与真实跨项目验收，原 Widget 接入不变。

应用后端（如 yoooni-agent 的 IT 客服伙伴）使用独立 [分析 API v1 合同](../../sdk/forge-consult-client/BACKEND.md) 和 [OpenAPI](../../sdk/forge-consult-client/openapi-backend.yaml)。SDK 0.4.0 的 `/backend` 入口沿用既有应用企业凭据、短期认证及幂等任务提交/查询/取消，新任务缺省 FORGE_FLEX：结构化分析、原图和人工资料证据、0–8 条实际有用的回复及调用方规则指导的 businessResult；旧任务和显式旧模式保持原合同。不使用员工密码、不执行工具或发送飞书。源码与测试交付、部署和真实模型验收分开记录，见 [新版合同任务](../../openspec/changes/consult-flexible-backend/tasks.md)。

管理员从业务咨询「配置 → 外部应用接入 → 管理应用接入凭据」进入 `/tools/fore-consult/access`，查看本实例授权、颁发、轮换/续期和撤销。只在当次生成后复制/下载私有配置，列表不含密钥或摘要；可选 Idempotency-Key 防止相同颁发请求重复执行，页面刷新复用非敏感草稿和请求标识，原独立多组授权仍兼容。分析开关未启用时可先准备授权，换票/分析仍须启用；页面不修改部署开关或重启。项目组使用自己的 Forge 时在本地颁发，凭据不跨实例。详情沿用上述合同和交接文档，不登记业务更新纸条。

业务系统咨询不是一个独立聊天页，而是一条跨浏览器、Java、WebSocket、Sidecar、Coding Agent、MCP 和本地业务证据的受控咨询链路。业务资源查询保持只读，源码工具探索前可由平台执行按授权目录限定的安全快进；模型不获得任意Git写命令。本文件是模块开发与排障的稳定入口；专题细节继续维护在设计文档中，避免在 README 复制多份实现。

快速导航：[架构总览](#架构总览) · [核心对象](#核心对象与职责) · [一次咨询](#一次咨询如何执行) · [状态与安全](#状态与安全边界) · [Graphify](#graphify-常驻查询) · [故障经验](#历史故障经验) · [运行手册](#运行手册) · [经验登记](#后续经验如何登记)

## 架构总览

```mermaid
flowchart LR
    UI["ForeConsultPage\n业务输入与状态"] --> API["ConsultController"]
    API --> SVC["ConsultService / DispatchService"]
    SVC --> PIPE["ConsultOrchestrationPipeline\nV1-V4 版本化编排"]
    PIPE --> CHAT["ClaudeChatService\nWS 会话与持久化"]
    CHAT --> POLICY["每轮解析业务默认账号与版本<br/>验证、只读状态与归属"]
    POLICY --> HISTORY["稳定平台会话＋持久问答<br/>账号变化创建新原生段"]
    HISTORY --> SM["Sidecar SessionManager"]
    SM --> ENG["Codex / Claude Adapter"]
    ENG --> RO["consult-readonly MCP"]
    RO --> KB["授权项目 Markdown / YAML 原文"]
    RO --> RELATED["授权关联项目原文与定向源码"]
    RO --> SYNC["源码工具前置同步<br/>签名POST + 授权项目 + 安全快进与状态证据"]
    SYNC --> GRT["GraphifyQueryService\n状态与总预算"]
    GRT --> SCHED["GraphifyQueryScheduler\n同键合并 + FIFO"]
    SCHED --> BACKEND["GraphifyBackend\n可插拔 MCP 适配器"]
    BACKEND --> GMCP["Graphify MCP Server\n进程级多项目缓存"]
    SYNC --> SRC["路径受限源码"]
    RO --> ROUTE["source_projects<br/>签名核验候选与服务端焦点"]
    ROUTE --> CATALOG["ProjectCatalog + ProjectAccess<br/>用户所选置首 + 管理员顺序后备"]
    ROUTE --> SYNC
    SYNC --> GIT["本地只读 Git 历史与行归属"]
    RO --> DB["冻结的资源绑定 → 系统/环境/启用校验 → 测试库只读查询"]
    RO --> WEB["consult_web → 已选环境账号 → 隔离登录与页面读取"]
    RO --> DESIGN["受限JS文档设计 / 预览"]
    DESIGN --> WASM["无宿主能力的QuickJS WASM"]
    WASM --> DOC["后端版式校验与Office产物"]
    DOC --> UI
```

最重要的边界：前端和 Java 管业务事实，Sidecar 管 Agent 生命周期，Agent 只通过受控工具读证据及生成会话文档；任何一层都不能用自己的局部状态替代全链路终态。

## 核心对象与职责

### 默认 AI 账号与历史接续

管理员沿用输入区的“设为业务默认”保存模型和账号；保存前检测登录、工作区授权与模型目录，不发送业务问题。检测失败保留原设置，成功后新旧咨询的后续提问统一使用新账号，正在生成的回答按原账号完成。配置抽屉展示当前账号、策略版本、检测时间和最近 50 条切换审计。仅业务咨询应用此策略，不影响开发会话。

咨询及平台聊天 ID 不变，原始创建账号留作来源。每轮实际准入解析服务端最新策略并固定版本；换账号建立新的原生线程段，切回旧账号也重新接续。服务端保存问答、工具依据及附件引用；旧原生历史缺失时读取已保存问答并明确缺口。长 SQL 和用户修正通过 `read_consult_history` 按 `nextOffset` 分页读取，不能只依赖摘录。历史是参考资料，资源授权仍需实时核验。原图片经 `read_consult_attachment` 返回真实图片内容，原生成文件继续按咨询身份访问。

已归档咨询只能阅读或延续新建。普通用户不新增账号操作；接续前检测失败保留输入和附件，不静默换回原账号。运行账号、请求 ID、原生段和状态持久记录；结果未知的业务问题不自动重放。此能力不修复账号凭据、不迁移供应商内部线程状态。实现与验证状态见[统一账号任务](../../openspec/changes/unify-consult-runtime-account/tasks.md)，尚待另行授权加载服务及真实账号验收。

咨询输入区的麦克风复用 Vibe Coding 的 Codex 听写，使用业务默认 Codex 账号。首问和追问均可录音转成草稿，确认后发送，无需启动 faster-whisper。浏览器需使用 HTTPS 或 localhost 并允许麦克风访问。听写不可用时可继续用文字咨询。官方 Codex 原生账号的已就绪咨询可点击“语音对话”连续交流，支持静音、挂断及主动恢复。开始实时对话前需先处理待发送的草稿或附件，挂断只结束音频。部署与真实音频验收见[咨询语音任务](../../openspec/changes/consult-voice/tasks.md)。

### 前端

#### 移动端咨询工作台

手机（<768px）默认进入咨询，顶部“咨询 / 系统图谱”切换保留原会话、消息阅读位置、草稿和附件；平板（768–1023px）为左侧图谱与右侧咨询，桌面保留原浮窗。原工具条收进“更多”纵向菜单，历史咨询继续使用同一个恢复入口。已知咨询上下文可切到图谱并聚焦已有系统，候选上下文不等于已确认的系统归属。

首问与追问共用`MobileConsultComposer`展示，状态与上传/发送仍由原页面和`ConsultConversation`持有。默认紧凑输入约97px；点击进入全屏编辑，可选标题、附件数量和缩略列表折叠展示，模型配置复用原控件与权限。完成或关闭保留草稿，回答期间可编辑，发送权限沿用现有锁定与恢复机制。

手机系统图谱复用同一显示配置、分类和拓扑数据，以独立的 `MobileSystemGraph` 展示层自动适配实际画布（20px安全边距）。节点统一64px，名称下置，默认隐藏连线文字；点击节点或关系线可聚焦直接关联，在底部查看方向与关系类型，关闭后保留视角。顶部提供紧凑分类和“定位全图”，画布支持单指拖动、双指缩放及缩放按钮；键盘方向键平移、加减缩放、Escape关闭详情。自动视角随数据及画布尺寸适配，用户手动调整后保留其视角，需点“定位全图”恢复自动适配。点击“咨询此系统”准备首查该系统的新咨询草稿，不归档或覆盖原咨询；服务端权限和自动识别规则不变。桌面和平板沿用原图谱展示。本地浏览器与自动化验证见[移动图谱任务](../../openspec/changes/mobile-consult-graph-readability/tasks.md)，不代表正式部署或真机验收。

编辑层监听`visualViewport`的高度与偏移，正文独立滚动，底部保留安全区域。布局与模拟视口验证不等于iOS/Android真实软键盘验收，具体证据和待办见[移动工作台任务](../../openspec/changes/mobile-consultation-workspace/tasks.md)。

#### 近期升级入口

图谱右上角232px折角纸签默认展示最近五项重大更新短标题，点击查看完整更新记录。近直角暖白纸面、右下折角与偏心金属钉；轻微倾斜，悬停或聚焦恢复水平，减少动态偏好下保持静止；352px详情抽屉无背景遮罩、独立滚动，不影响咨询草稿和图谱操作。纸签可收起，当前账号在本机浏览器记住当前批次；历史咨询旁“更新”入口可恢复纸签与详情，新重要批次会重新显示。窄屏只保留“更新”入口。内容和交互边界见[公告设计](../../openspec/changes/consult-upgrade-announcement/design.md)，验证状态见[任务](../../openspec/changes/consult-upgrade-announcement/tasks.md)。

#### 更新小纸条登记

仅业务咨询板块对实际业务人员有直接使用价值的新能力、重要交互变化、旧限制解除或操作方式变化，在同次改动中向[登记文件](../../frontend/src/features/fore-consult/data/upgradeNotes.ts)的`CONSULT_UPGRADE_NOTES`追加一条记录。使用唯一稳定`id`、`YYYY-MM-DD`日期、简明标题和一句变化/用法摘要，必要范围写入摘要；同一更新更正沿用ID，不覆盖其他历史。默认纸签取日期倒序前五条标题，少于五项按实际数量展示，详情保留全部记录，同日沿用登记顺序。同日一批记录ID形成提示版本，新增重大记录会重新提示；仅改原文不重新打扰。

纸签与完整详情均只展示业务人员直接受益的咨询重大变化，标题与摘要说明业务用法和价值；管理员账号配置、流程候选/评测/发布、源码与 Git 排障等开发运维内容，即使属于咨询模块也不收录；全平台导航、通用页面交付预览、主机/SFTP 等其他模块更新及普通修复不收录。历史误收记录保存在登记文件的`EXCLUDED_UPGRADE_NOTE_HISTORY`，仅留档，不参与展示、排序或提示版本。

内容面向业务同事，说明“更新了什么、现在怎么用”，不照搬Git日志。只写有证据的变化；尚未部署或运行验收时在摘要/范围明确状态，不能宣称已经上线。普通内部重构和无感小修复无需登记。登记随源码提交并随前端版本发布，不是后台在线编辑；无需新增数据库或公告推送服务。

提问始终自动识别，首问没有系统选择框或模式切换，标题可由问题生成。点击图谱系统仅标记首查源码上下文，保留问题及附件并轻提示优先探索；未命中后按管理员配置的其余顺序，从上往下结合截图定位并追到服务端。没有标记直接采用管理员顺序，不按使用频次或由模型重排。管理员在配置中上移/下移并保存；最多八个候选，标记不等于确认归属。顺序对新咨询生效；启动cwd只是锚点。配置按完整源码路径关联，不因目录名与登记名不同而失效；首查优先项失效时自动按管理员有效候选顺序继续，不阻断提问。原对话可纠正焦点且保留草稿，桌面首问Enter发送、Shift+Enter换行，输入法选字回车不发送；创建失败显示原因和重试入口，问题与附件保留。旧单项目咨询保持原范围，见[自动定位设计](../../openspec/changes/automatic-consult-system-routing/design.md)及[任务/部署状态](../../openspec/changes/automatic-consult-system-routing/tasks.md)。

- `frontend/src/features/fore-consult/pages/ForeConsultPage.tsx`：系统、模块、菜单、问题分类、咨询版本和当前咨询状态。
- `frontend/src/features/fore-consult/components/ConsultConversation.tsx`：底层开发会话的只读/受控展示，不得抢占 Vibe Coding 当前会话。
- `frontend/src/features/fore-consult/api.ts`：业务咨询 HTTP 契约。
- 首问输入区与当前咨询窗口支持直接拖入文件，落下后进入原附件列表，无需打开选择器；仍可粘贴或点击附件。沿用10个附件及服务端上传限制，拖入文件夹、不可操作或超额时显示原因，不自动发送。行为与验证见[咨询附件拖入](../../openspec/changes/archive/2026-11-10-consult-file-drop/tasks.md)。

### Java 业务模块

- `ConsultController`：咨询、追问、归档、附件和历史 API。
- `ConsultSourceRoutingService`：从权威项目目录投影候选，逐次核验范围并保存模型定位或用户焦点；与人工确认的数据归属分离，不扩大数据库授权。
- `ConsultService`：咨询聚合与持久化门面。
- `ConsultDispatchService`：创建或复用底层 Agent 会话并发起一轮。
- `ConsultOrchestrationPipeline`：按版本执行标准、优化、生产备库和动态证据步骤。
- `ConsultEvidenceRouteService`：把跨系统候选转为已确认的会话级证据授权，不能只凭目录名扩大数据库范围。
- `ConsultAgentRunMetadataProvider` / `ConsultAgentRunCompletionListener`：把业务咨询元数据与 Agent 运行完成事件连接起来。
- `ConsultSessionRepository`、`ConsultTurnRepository`、`ConsultTurnTraceRepository`：咨询、轮次和运行轨迹事实。

### Claude Chat 与 Sidecar

- `tools/tool-claude-chat/.../ClaudeChatService.java`：Java 会话状态、WebSocket 命令、持久化与观察者广播。
- `sidecar/claude-agent/src/sessionManager.ts`：引擎会话、轮次、取消、工具和子 Agent 权威状态归约。
- `sidecar/claude-agent/src/codexSecurity.ts`：`consult-readonly` 工具策略与系统安全边界。
- `sidecar/claude-agent/src/readonlyMcp.ts`：源码、会话资源绑定查询和 ERP 备库 DDL 静态核验的短生命周期门面，不装配固定数据库连接。
- `sidecar/claude-agent/src/graphifyRuntime.ts`：进程级查询服务、项目状态和本机 HTTP 协议。
- `sidecar/claude-agent/src/graphifyQueryScheduler.ts`：跨会话单并发 FIFO、同键合并和成功结果缓存。
- `sidecar/claude-agent/src/graphifyMcpBackend.ts`：官方 MCP/Python 生命周期适配器，可替换而不污染业务编排。

## 一次咨询如何执行

1. 前端提交系统、模块、菜单路径、问题和附件。
2. Java 保存咨询事实，分类问题并按选定版本构建编排上下文。
3. 证据路由冻结当前会话允许访问的业务系统；未确认候选不能自动变成权限。
4. `ConsultDispatchService` 发起底层 Agent 轮次，Java 只把“已送达 Sidecar”视为传输结果。
5. Sidecar 为咨询会话固定注入领域知识与 `consult-readonly`，不开放任意 Shell 或文件写入。
6. Agent 先查领域知识；需要实现证据时调用 `source_context`，再精确 `source_read`，最后才允许限定子目录 `source_search`。
7. 根 Agent 最终回复、最新 `agentsStates`、工具闭合和根 `turn/completed` 共同确认后，Sidecar 才上报权威终态。
8. Java 保存轮次、Trace 和结构化证据，前端解除发送门禁；输入区始终允许编辑追问草稿。

URL 是可选定位线索。平台共用咨询规则要求先利用截图、页面文案、模块及业务标识查询知识与源码，菜单未命中仍继续图谱定位；确有无法消除的页面歧义或定位能力缺口时，再请用户提供地址并说明具体缺口。规则覆盖各编排版本、已发布流程和历史咨询的后续追问，不扩大工具或系统权限。当前实现及待运行验收见[自主定位任务](../../openspec/changes/consult-explore-before-url/tasks.md)。

## 状态与安全边界

### 四层状态不可混用

| 层 | 权威事实 | 常见误判 |
|---|---|---|
| 浏览器 ↔ Java | HTTP/WS 是否连通、页面是否持有最新快照 | 页面有连接不等于 Agent 在运行 |
| Java ↔ Sidecar | 命令是否送达、Sidecar 是否报告终态 | WebSocket 写入成功不等于中断成功 |
| Sidecar ↔ 根 Agent | turn、工具、最终回复、协议终态 | 收到一段 assistant 文本不等于本轮结束 |
| 根 Agent ↔ 子 Agent | 最新 `agentsStates` 权威快照 | 只能增加的本地集合会留下陈旧子 Agent |

不确定时进入 `FINALIZING/正在收口` 并复核，禁止提前把待发送消息送入下一轮。

传输断线不等于Agent任务结束。Java与Sidecar重连时保留原轮次身份，先核对Sidecar快照，活动轮次继续接收回答；确认没有活动、审批或后台任务后才恢复上下文，未确认不置空闲、不重发原问题。浏览器漏收结束事件时，以属于本轮的可信Runtime终态解除残留运行锁；原生已保存回答可通过重新进入原会话恢复阅读。实现、故障证据和部署状态见[会话恢复设计](../../openspec/changes/recover-interrupted-chat-session/design.md)及[任务](../../openspec/changes/recover-interrupted-chat-session/tasks.md)。

### 咨询只读策略

- 管理员在业务咨询右上角“配置”查看/修改全局附件上传与文本读取限制，并查看数据库地址、环境和已发布流程选择。附件策略保存后影响所有用户的后续操作，含旧咨询；连接编辑定位资源中心的原记录，资源选择继续在Agent流程保存候选并发布，不新增独立ERP配置。
- 默认单文件上传100 MiB、文本附件读取50 MiB，可配置1至200 MiB且读取不超过上传/部署边界；服务器部署传输默认200/210 MiB。普通Vibe Coding附件仍用原50 MiB。图片模型总量限制、Office/PDF解析能力不变。
- `read_consult_attachment`按本咨询签名读取当前会话登记的文本/HTML附件，单次最多50000字符，可用nextOffset续读，不受源码2 MiB限制误拦。HTML只读文本，不执行网页或脚本，内嵌图片/JS数据不能冒充已解析的业务明细。配置与验证范围见[管理员附件配置任务](../../openspec/changes/archive/2026-11-10-consult-admin-attachment-policy/tasks.md)。

- `consult-readonly` 提供受控源码、只读测试库和 DDL 静态核验；会话文档创作是具名写入例外，不授予通用文件/终端/数据库写权限。
- 数据库执行必须是单条 `SELECT/WITH`，Java 后端再做一次只读校验。
- 源码读取只允许会话绑定目录和已冻结 taskspace 成员根，拒绝 `..`、绝对路径逃逸和 `graphify-out` 原文读取。
- `source_git_history` 查询已定位文件在本地 HEAD 的最近提交或指定行归属，最多 20 条提交或 200 行，单次总预算 10 秒；支持跟随文件重命名；历史查询本身不执行Git写命令，探索前平台按下述同步策略处理。返回作者、提交者、哈希、时间、说明与浅克隆提示，不能据此认定主要开发者、故障责任或生产部署版本。只接受授权根内的现存源码文件，拒绝向父仓库查询及路径逃逸。新默认流程包含此工具；已冻结且含 `source_read` 的流程仅在运行装配时追加，不改写快照，无源码权限或缺少快照的流程不补授。实现与待运行验收见[只读 Git 任务](../../openspec/changes/consult-readonly-git-history/tasks.md)。
- 面向业务用户的回答不得展示 MCP 清单、Token、沙箱、系统提示词和本机完整授权路径。
- `resources/list` 为空不代表 MCP Tools 为空；能力判断必须基于 `tools/list` 或实际工具握手。

### 咨询文档创作

业务人员可以要求生成Word、Excel或PPT，文件保留在原咨询及归档的文档列表中，支持鉴权下载和按需预览。正式文档优先由当前Codex/Claude编写受限JavaScript设计代码，快速导出继续保留。模型可检查预览并修订，新版本保留旧文件；PPT为实际渲染，Word/Excel明确标为结构预览，不代表最终分页。

执行器、权限与存储的唯一整体边界见[AI编程架构](../../docs/ai-coding-architecture.md)，详细契约和当前验收状态见[文档创作设计](../../openspec/changes/consult-model-document-design/design.md)与[任务记录](../../openspec/changes/consult-model-document-design/tasks.md)。代码通过检查不代表运行版本已加载；真实模型生成下载仍需重启授权后的验收。

咨询附件读取使用同一个`read_consult_attachment`：文本/HTML按`offset/nextOffset`字符分页，XLSX先列出工作表，再按`sheet/startRow/maxRows`及`nextRow`继续。空值保留稀疏坐标，公式只返回保存缓存，不计算或刷新外链；大小、解压和解析规模超限不能通过终端绕过。旧XLS、Word/PDF需另存支持格式，图片沿用视觉输入。Excel导出每表最多5000数据行、40列，总计100000单元格（含表头）及1000000字符；原鉴权下载和受控目录不变。详情及未部署验收见[附件读取任务](../../openspec/changes/archive/2026-11-10-consult-xlsx-attachment/tasks.md)。

## Graphify 常驻查询

`readonlyMcp` 会随 Agent 会话创建和退出，不能承载大图缓存。Graphify 因此由 Sidecar 主进程托管：

```text
consult-readonly
  -> 127.0.0.1:<sidecar-port>/internal/graphify/query
  -> GraphifyRuntime
  -> GraphifyQueryScheduler
  -> GraphifyBackend
  -> python -m graphify.serve
  -> query_graph(project_path=当前项目)
```

- Graphify 官方 Server 按 `project_path` 缓存图并在文件变化后热加载。
- 内部接口与 WebSocket 共用端口，只监听 loopback，并使用 Sidecar 每次启动生成的随机 Token。
- 相同查询共享一个 Promise，不同会话的高成本查询按 FIFO 串行，禁止同时轰击一个 stdio/Python 运行时。
- 冷启动超过同步等待预算时返回 `GRAPHIFY_WARMING`，后台加载继续；后续请求复用正在执行的任务或结果缓存。
- 只有 Python/MCP 启动不可用时才允许回退 `graphify query` CLI，而且 CLI 与常驻请求共享一个总截止时间。
- 单次查询失败不销毁共享 Python；传输断开、进程退出或连续基础设施失败达到阈值才重建。
- CLI 仍失败时，只有小于安全阈值的 `graph.json` 才允许 Node 直接解析；大图直接给出可恢复的降级结果。
- 本机常驻能力需要 `graphifyy[mcp]`。`graphifyy 0.9.16` 与 `mcp 2.x` 不兼容，当前须固定 `mcp<2`；运行时只探测，不在业务请求中自动安装依赖。

官方参考：[Graphify CLI](https://graphify.com/docs/cli) · [Graphify MCP Tools](https://graphify.com/docs/mcp-tools) · [Graphify GitHub](https://github.com/Graphify-Labs/graphify)

## 历史故障经验

| 现象 | 根因 | 已固化的不变量 |
|---|---|---|
| 业务回答暴露大段系统安全边界 | 把内部 Prompt 拼进了用户消息或回答规范未隔离 | 系统约束走引擎配置/会话信封，不进入用户消息历史 |
| “MCP resources 为空，所以没有工具” | 混淆 MCP Resources 与 Tools | 能力以 `tools/list`、握手和真实调用为准 |
| Windows 只读沙箱中连 `rg` 都拉不起 | OS 沙箱与只读业务能力耦合 | 关键只读证据通过 MCP 提供，不依赖任意 Shell |
| 全仓搜索耗时、误扫缓存 | 模型拿到原子 Grep 后无门控探索 | 固定 domain knowledge → Graphify → 精确读 → 限定搜索 |
| taskspace Junction 被判越界 | 逻辑工作区根被错误当成唯一物理根 | 冻结成员真实根集合，逻辑路径映射后逐根校验 |
| 聚合根小图遮蔽成员仓完整图 | Graphify 只选第一个图 | 按模块/路由选择成员项目，查询显式传 `project_path` |
| 262 MB 图查询 60 秒超时 | 每次 CLI 冷加载，失败后又同步整图 `JSON.parse` | Sidecar 常驻 MCP；大图禁止进程内 JSON 回退 |
| 声称常驻但仍固定 60 秒失败 | 常驻查询等待 45 秒后销毁 Python，再串行启动 45 秒 CLI，超过外层 60 秒预算 | HTTP 等待与后台预热解耦；常驻/CLI 共用 52 秒总预算；WARMING 不启动 CLI |
| 一个咨询慢查询拖垮其他咨询 | 短生命周期子进程的协调器不是全局锁，多个会话并发调用同一 MCP Client | Sidecar 进程级 FIFO；同键合并；查询服务、调度器、后端分层 |
| 已安装 `graphifyy[mcp]` 仍提示 MCP 未安装 | 0.9.16 错误接受 `mcp 2.x`，但运行时代码仍依赖 1.x 的 `AnyUrl` | 部署固定 `mcp<2`，并用真实 import/握手验证而非只看包已安装 |
| 两个 MCP 并发一起卡死 | `Promise.all` 绑定终态且同步工作阻塞事件循环 | 独立任务有硬截止、取消和 `allSettled` 语义 |
| 后端 RUNNING、Sidecar active=false | 中断只确认消息送达，没有业务回执 | 中断有 Ack；空中断幂等收口；超时主动核对 |
| 待发送消息提前进入下一轮 | 最终文本或旧子 Agent 计数被误作终态 | 只接受根 turn 终态、最新子 Agent 快照和工具闭合 |
| 长命令被 5 分钟看门狗误杀 | 只看单个 shell 是否输出，忽略 Agent 正在 `wait` 轮询和整轮仍有活动 | 非 MCP 工具必须同时满足“工具静默 + 整轮静默”才终止；硬总时长仍保留 |
| App Server 正常结束却提示 3 秒未退出 | Windows `taskkill /T` 与 stdio 句柄关闭需要逐级收口 | 进程树清理采用更实际的 10 秒确认窗口，队列仍只在确认退出后释放 |
| 业务咨询切换 Vibe Coding 标题/会话 | 两个模块共享前端活动会话状态 | 咨询只引用底层会话，不修改 Vibe Coding 导航选中态 |
| 改了 Sidecar 但重启后仍是旧行为 | 只重启 Java，旧 `dist` 和旧 Sidecar 仍占端口 | Supervisor 重启先回收旧 Sidecar、构建最新 dist、再启动 |
| MCP 调用长期无输出 | 外部 RPC 无硬截止、无阶段和取消传播 | 每个外部调用有 idle/hard timeout、阶段、终态和 finally 清理 |

专题根因与修复证据见：

- `ai-docs/kai-toolbox/bug/多引擎统一工具注入/业务咨询源码只读能力缺失/业务咨询源码只读能力缺失.md`
- `ai-docs/kai-toolbox/design/业务咨询跨系统证据路由/`
- `ai-docs/kai-toolbox/design/业务咨询Agent可观测与评测闭环/`
- `ai-docs/kai-toolbox/design/业务咨询双版本调度/`
- `ai-docs/kai-toolbox/design/Vibe Coding多引擎作业状态/`
- `ai-docs/kai-toolbox/design/业务系统咨询架构/`

## 桌面对话与延续

PC 默认以有边距的面板打开本人最近创建的咨询（管理员也不自动进入同事的咨询），保留画布背景；可主动展开、还原，归档保持只读。桌面追问直接在面板内编辑，底部沿用当前主题；图谱设置从顶部“更多”按需打开纵向菜单，不另设常驻工具栏。顶部“新建咨询”打开独立草稿；“延续新建”选择旧内容作为参考，输入新问题后才创建新咨询，原会话不自动归档。北京时间跨天显示可忽略提醒，仍可继续原会话。

延续入口 `POST /api/fore-consult/sessions/{sourceId}/continuations/{requestId}` 的 requestId 为浏览器保存的UUID。同用户、来源、请求指纹重试返回同一新咨询；新问题应使用新UUID。仅允许延续本人记录，服务端读取最近六轮已保存问答，每列至多1000字符、总JSON至多16000字符；不迁移附件读取权、工具日志、旧提示词、数据库绑定或原生线程。新会话使用当前发布流程和资源授权。未同步内容不足会明确拒绝，保留草稿可重试或直接新建。

来源ID、标题、捕获时间和轮数保存在现有证据快照，摘录冻结在新会话提示词；修改系统定位不会丢失来源引用。无需人工数据库脚本。实现、专项检查与待部署状态见[任务](../../openspec/changes/consult-desktop-conversation/tasks.md)。

## 运行手册

### 咨询一直“执行中”

1. 查浏览器是否收到最新 Java 状态快照。
2. 查 Java 的 Sidecar 连接、`sessionId + turnId` 和中断 Ack。
3. 查 Sidecar 根 turn、未闭合工具和最新 `agentsStates`。
4. 若 Java 为 RUNNING、Sidecar 无活动轮次，执行指定会话状态核对，不先重启全栈。

### `source_context` 超时

1. 确认项目存在 `graphify-out/graph.json`，记录文件大小。
2. Sidecar 日志应依次出现 `[graphify-backend] ready`、`[graphify-runtime] query-start/query-ready`；缺失时检查 `GRAPHIFY_PYTHON` 与 `import mcp`。
3. 调用 `GET /internal/graphify/status` 核对 backend、activeKey、queued 和项目 `COLD/WARMING/READY/DEGRADED`；接口只允许 loopback Token 访问。
4. `WARMING` 表示后台仍在加载，不应看到 CLI 冷启动或 Python 被关闭；只有 `UNAVAILABLE` 才允许在剩余预算内回退。
5. 大图不得看到 Node 进程整文件解析；应返回“跳过不安全回退”。

### 修改 Sidecar 后未生效

1. `npm test` 验证源码。
2. 使用 Supervisor 的重启能力，不直接覆盖正在运行的 `dist`。
3. 确认旧 18890 监听者已退出、最新 `build-manifest.json` 已生成。
4. 新 Sidecar 日志确认协议版本和新能力状态。

## 后续经验如何登记

新问题修复后，先更新对应 Bug/设计文档，再把可长期复用的结论压缩成 README 一行。不要把聊天经过或临时日志整段堆进 README。

建议格式：

```text
现象：用户可观察到什么
错误假设：当时为什么会判断错
根因：哪个边界或契约缺失
不变量：以后代码必须始终满足什么
观测：用什么状态、日志或指标证明
回归：哪个自动化场景防止复发
专题文档：完整证据链接
```

只有满足以下任一条件才进入本 README：跨进程边界、容易重复踩坑、影响安全/终态/数据正确性、需要运维判断。单个页面样式或一次性业务规则留在对应功能文档。

## 咨询数据库配置

1. 在项目库登记真实业务系统，源码目录须与咨询目标完全一致。
2. 在“AI交付中心 → 系统资源 → 数据库与中间件”登记测试连接并绑定该系统；不能仅导入连接而不绑定。
3. 在“Agent管理 → 业务咨询 → 流程节点 → 数据库资源”选择绑定，保存候选并发布后，新建咨询使用。

未选择、无唯一系统、停用、生产或未知环境会拒绝查询，不回退ERP/SRM/SCM独立配置。旧咨询保留选择快照；修改连接影响后续查询，停用绑定立即禁止后续查询。旧专属开发页只保留到统一配置的引导，历史配置不删除。

本次实现不含服务重启或同事部署实例的配置变更；验证状态见[统一咨询数据库入口](../../openspec/changes/consult-bound-databases/tasks.md)。

## 验证命令

```powershell
cd sidecar/claude-agent
npm test
npm run build

cd ../..
mvn -pl tools/tool-fore-consult -am test
```

### 业务咨询候选发布（开发迭代）

业务咨询管理员保存候选后可直接发布；未评测、未通过或分数不足95均不阻止发布，结果仍如实保留供参考。只读能力、MCP绑定、原管理权限和显式发布保持；数据库资源选择对新咨询生效，旧咨询保留快照。其他Agent策略不变。实现与待部署验收见[变更任务](../../openspec/changes/allow-unevaluated-consult-release/tasks.md)。


### 咨询的多环境 Web 登录账号

核对公开网页时，在原咨询中发送“打开 https://example.com，点击 Learn more，返回跳转地址”。拿到落地地址后，可继续说“点击这个页面的 Domains”，或请助手试点一个菜单。助手按上次成功回执重新打开页面，返回实际点到的链接及地址。

查看测试账号的折叠菜单时，告诉助手站点和页面上的菜单名称。助手沿用已授权的账号，通过 `consult_web READ` 的 `menuName` 参数在离线页面展开可识别的导航控件。成功时回执会区分本次展开和原已展开，并返回可见条目。未找到控件、点击后未显示子项或登录失效时，按实际步骤提示。可在原咨询的「我的系统账号」中检查登录。[咨询网页验收状态](../../openspec/changes/consult-browser-navigation/tasks.md)

已绑定站点的业务追问走该咨询的账号工具。独立浏览器或本轮账号工具已接管网页访问时，原咨询关闭宿主桌面浏览器。询问报表数据时，`READY` 只确认助手读到了页面；具体数值仍要核对查询返回的明细。如果页面用 POST 搜索而只读 GET 返回异常，回答应标明未能核实的结果。咨询只展示业务文字和实际失败说明，运行日志保留原工具事件。[11 月 21 日故障与部署验收](../../openspec/changes/consult-browser-navigation/tasks.md)

管理员展开咨询配置中的“Web登录账号与环境”，复用资源中心应用账号，为同一系统关联DEV、TEST、UAT等实例；没有账号时从该区进入资源中心登记。baseUrl填写实际应用地址，账号密码只在资源中心保存；仅用于网页登录时可不填登录API路径，接口调用是否可用不影响Web账号选用。随后在“多选咨询数据库 / Web账号与发布”中勾选Web绑定、保存候选并发布，新咨询才使用新选择；旧咨询保留快照。普通用户仍直接发送问题或截图。

助手通过consult_web的DISCOVER发现已授权账号，READ按用户URL或明确环境选择绑定并登录读取正文。loginPage表示同源网页登录路径，缺省从baseUrl进入；原账号loginPath仍表示登录API，不要混填。多个环境无法确认时再询问URL；同一失败账号不反复尝试，可选择同环境其他已授权账号。返回实际账号、环境与状态，不把DEV验证当成UAT事实。

当前使用隔离浏览器的标准密码表单登录，支持LOCAL/DEV/TEST/UAT，禁止生产资源。页面仅供读取，不开放任意应用CALL或业务操作；登录结束后非读取HTTP、WebSocket和ServiceWorker被阻断，依赖这些请求的页面可能不完整。验证码、跨域SSO和复杂登录未实现，失败明确显示待核验。账号/绑定停用后禁止后续读取，登录态最多15分钟且不落盘。状态和实际部署验收见[任务](../../openspec/changes/consult-web-environment-accounts/tasks.md)。

### 管理员一键同步相关项目

业务咨询「配置」中的「项目源码」提供「一键 Pull 相关项目」。点击后按**已保存的前8个可用候选**逐项重新检查当前分支上游，展示项目目录、状态、检查时间、分支及提交。候选修改须先保存；手动检查不复用自动探索的五分钟缓存。一项失败继续其余项目；断连显示结果未知，可再次检查确认。同步期间请等待结果后关闭配置。

只允许管理员操作，复用现有安全快进与仓库锁；脏文件、分叉等情况保留本地内容，不切分支、不重建Graphify。检查时已是最新不代表生产已部署。接口为GET `/api/fore-consult/source-sync`及POST `/api/fore-consult/source-sync/{project}`，不接收任意目录。实现及待运行验收见[管理同步任务](../../openspec/changes/consult-manual-source-sync/tasks.md)。

### 咨询源码自动同步

源码初始化不等于持续同步。咨询的源码工具在实际探索某个已授权项目之前，通过签名POST复用项目Git能力检查当前分支上游，安全快进后再读取；同一项目五分钟内复用检查。无定时全库扫描、不自动切分支。脏文件、未跟踪文件、分叉、无上游或远端异常均保留本地内容；工具明确标记未确认最新，Git原错误和连接凭据不进入对话。并发同步中或HTTP结果未知时停止本次读取，防止与后台更新竞速；旧接口未部署时明确降级为本地证据。

同步前后均核对会话范围和目录，已归档会话不触发同步。返回检查时间和检查时提交，不保证检查后工作树未变化，也不证明生产已部署。Graphify/初始化资料不随pull自动刷新，关键业务结论仍核对当前源码。实现和待运行验收见[设计](../../openspec/changes/consult-source-auto-sync/design.md)与[任务](../../openspec/changes/consult-source-auto-sync/tasks.md)。

### 业务咨询人话Skill

核查规则按任务触发：具体记录先发现授权资源，绑定失败不等于无数据；现场版本与源码不符时不使用旧公式解释新结果；SQL先核结构与数据库版本，再以指定单号小范围验证关联粒度、数量和金额。未核验DDL或未执行时明确草稿状态，不把超时当空结果。操作问题提供已核实的菜单、查询条件和字段；连续追问保留最新修正，“回复业务员”直接给可转发正文。规则只指导现有能力，不自动修复资源配置或补造业务知识；SDK无工具调用仍仅基于调用方资料。

默认只给一小段可信的业务结论，答完就结束，不自动加下一步、协助任务或来源/环境尾注。只有用户明确问操作、确需用户动作才能继续或影响办理判断时才补必要说明。通用规则与当前单据实际原因分开，未查明就直接在结论里说“具体原因还未确认”，不再解释后台不能查的原因。未查询数据库时不列已配置DEV等信息；实际使用测试数据作答时仍就地限定结论范围。先使用已有信息和授权能力，不重复索取；显式技术追问保留准确表字段和SQL，用户要求转交时才给具体协助。

规则唯一源为[咨询人话Skill](../../.agents/skills/consult-plain-writing/SKILL.md)。Maven将该文件随模块打包，统一提示词出口显式注入，覆盖新咨询、追问、v1-v4、已发布与冻结流程，无快照旧会话也有装配兜底；SDK的FORGE三条候选也复用此源，每条独立执行宪法，JSON字段和证据协议不变。不依赖个人插件路径，不改已保存问答、证据记录和工具权限。服务加载新资源并重新装配后生效，在途回答不承诺即时切换。接线测试与真实回答验收分别记录在[任务](../../openspec/changes/consult-plain-writing-skill/tasks.md)，案例、事实边界和判定标准见[回答验收案例](../../openspec/changes/consult-plain-writing-skill/acceptance.md)；用例准备不等于真实模型已通过。

### 需求反馈与建议清单

点击业务咨询的「需求反馈」，填写原始建议，选择「整理成需求描述」后核对标题、遇到的问题、期望改进和可选完成标准，再提交。整理失败也可手动填写；提交响应丢失时重试同一份内容不会重复登记。原文和草稿会保留，关闭/刷新后同一登录用户可继续填写（浏览器存储不可用时仅页面内保留）。

桌面右下小卡片展示最近三条及总数，点击查看完整分页清单；手机从更多功能进入同一抽屉。清单对平台登录用户可见，不展示提交人账号。新建议先审核：只接受业务咨询优化，拒绝扩权、放开限制及其他系统需求；审核失败不放行，提交人可重试。通过后幂等登记现有需求池，复杂需求人工接续，简单展示改进自动排队。旧建议不自动开发。

自动开发首期只调整四个咨询展示组件的现有文字与样式，不修改逻辑、权限、API、测试或依赖。同仓[consult-suggestion-development Skill](../../.agents/skills/consult-suggestion-development/SKILL.md)复用无工具Agent生成补丁，宿主在独立工作树执行AST范围、语义审核、类型、组件测试及静态门禁，通过后真实作者commit。最多两次修正，失败保留产物；清单显示理由和提交号。“已提交”指独立分支待合并验收，不代表上线。

源码根默认为服务工作目录，可用`toolbox.consult.suggestion-development.project-root`指定咨询仓库，遵守ProjectAccess，需要frontend/node_modules、真实Git作者及Forge门禁jar。工作树位于`~/.kai-toolbox/consult-development/<建议UUID>`，分支为`consult-suggestion/<建议UUID>`。不自动改写当前工作区、merge、push、重启或发布；开发中断等待核对。启动schema幂等，无人工SQL。专项验证和真实模型/运行验收分别见[审核自动开发任务](../../openspec/changes/consult-suggestion-automation/tasks.md)。

「需求建议 → 开发会话」展示清单专属后台开发会话，按需求记录真实审核、编码、验证与提交过程，打开时自动刷新，关闭后后台继续工作。建议卡片及需求池会回写“待实现 → 实现中 → 待发布”；失败保留待实现并说明接续原因，待发布表示已验证和提交、尚待合并验收与发布。会话为队列的持久业务上下文，各模型阶段仍复用已有无工具执行器及真实引擎回执，不冒充原生连续Thread或Forge监督会话。普通用户只读安全阶段记录，不能借此改变工具或资源权限。

## 项目内业务知识

咨询按现有候选项目身份和授权范围读取该项目的 `docs/INDEX.md`、`docs/domain/`、`openspec/specs/`，不再依赖公共 `project-domain-knowledge` 仓库或 Domain Knowledge MCP。`knowledge_query` 保留只读门面；`source=domain` 返回原文及相对文件路径，`project` 使用 `source_projects` 返回的候选 ID。检索后用 `get_knowledge` 的 `arguments.path` 读取指定文件。截断资料可通过 `source_read` 分段继续读取；每次查询重新读取文件，保留 YAML 的归属、可信度及未确认项。

跨项目知识与关系按已授权项目分别核对原文和定向源码，推断标待确认。Graphify 按需辅助复杂关系。旧 `source=topology` 返回 `RETIRED`，`source=all` 兼容保留项目原文结果。旧“分析链路”按钮移除，历史连线与已确认的数据归属继续读取，旧分析接口返回 410。验证与上线状态见 [退役任务](../../openspec/changes/retire-central-topology/tasks.md)。

默认流程统一使用 `source=domain`，已发布及冻结流程在每次提示词渲染时追加当前知识来源规则，覆盖旧节点中的公共图谱指令。知识检索采用关键词匹配，仅扫描上述三个位置；索引链接到其他目录的已有文档时，由 `source_read` 按授权路径读取。资料缺失时继续定向核对源码并说明缺口，回答覆盖度取决于咨询实际使用的项目目录内资料是否完整。

DDL 优先核对目标项目实际 SQL 文件或授权数据库元数据。迁入的 `ddl-baseline.md`、旧继承配置及历史知识不能证明当前结构；多文件或后续迁移需进一步确认，源码 schema 也不等于目标数据库已部署。

实现及验收状态见 [项目知识适配任务](../../openspec/changes/consult-project-local-knowledge/tasks.md)。本次不更改资源权限，不自动重启服务。
