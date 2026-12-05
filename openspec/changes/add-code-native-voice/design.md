## Codex 普通听写（2026-11-02）

普通麦克风输入与双向通话分离。Codex 引擎复用当前 Forge sessionId，经既有会话访问策略解析服务端保存的 codexHome；只用 App Server `getAuthStatus` 取该账号认证，再由 Sidecar 连接桌面客户端的独立 `/backend-api/dictation/stream`。不调用 thread/start、turn/start、thread/realtime，也不占用或中断原线程 writer。其他引擎及咨询、工作助理原有 Whisper 听写不变。

Vibe Coding 首页对话区恢复电话快捷操作，桌面和手机空输入区放在麦克风旁。依据 OBJ-01、CTX-01、DENS-01 和 FEED-01，操作继承当前开发会话，复用现有通话控制、禁用状态和挂断恢复焦点。录音转写与通话互斥。保留会话控制入口，便于手机有草稿时继续通话。入口沿用官方 Codex 开发会话范围。

协议依据为本机 Codex 桌面 26.1027.3384.0 的静态实现与配套 CLI 0.162.1 生成类型；独立听写流为客户端内部协议，并非官方承诺稳定的 App Server RPC。固定官方上游，不接收浏览器传入的账号、凭据或 URL。ChatGPT 登录账号实测握手成功；API Key 登录和第三方网关明确不支持，不暗中降级 Whisper。内部协议变化必须报错，不可把短通话当听写替代。

浏览器沿用既有录音，停止后本地解码并转换为 16kHz 单声道 PCM16LE，最多 120 秒、3,840,000 字节。Java 先鉴权再有界读取请求体，通过既有 Sidecar RPC 请求 ID 返回最终文本。凭据和音频不落日志、聊天历史或磁盘；上游错误不回传凭据及任意响应正文。所有后台听写含 4 个并发上限及连接/完成超时，拒绝不完整结果，不自动重试。

适用 OBJ-01、NAV-01、CTX-01、DENS-01、FEED-01、AI-01、EVID-01、CTRL-01、IDEM-01，无例外。对象仍是当前会话；沿用常驻麦克风、取消及停止按钮，不新增页面。识别结果只追加草稿，不自动发送，不创建需求或任务。每次停止最多发送一次；切换会话、账号或引擎卸载录音组件并中止结果回填，迟到结果不得进入新草稿。失败保留既有草稿和可见错误，用户可重新录音；退出页面释放麦克风。取消尚未发送的录音不发请求；HTTP 中止不宣称已经撤销送达上游的转写，服务端在有限超时内释放连接。

定向验收覆盖账号与会话访问、PCM 限额、协议终态/修订、错误、重复停止、迟到结果及既有非 Codex 录音。键盘、手机权限/录音格式与真实识别需浏览器实测；当前握手成功不等于手机识别验收。新版 Java/Sidecar 激活仍须本次独立重启授权。

可用性失败时，麦克风入口改为状态与恢复动作，手机点击可查看原因和显式重新检查；不再只依赖 disabled 按钮的 title。重新检查只读取可用性，不录音、不转写、不发送，也不切换 Whisper。恢复成功后回到普通听写入口，开始录音仍二次检查浏览器支持、服务可用性及会话禁用条件。

主会话、分屏、悬浮完整态和迷你态共用原生听写按钮；最小化气泡长按走同一后端转写，完成后展开原草稿，不沿用 Codex 自动发送。浮窗关闭、账号或引擎变化时取消本地媒体与回填资格；其他引擎的迷你态直接发送语义不变。

## Context

基线 HEAD 为 59c39e2。Graphify 2026-08-25 图谱将调用链定位到 ChatPage/useClaudeChatSocket → ClaudeChatService/SidecarClient → sessionManager/runCodexTurn/runCodexAppServerTurn；已按当前源码补齐。现有 app-server 为每个 Forge 轮次创建进程，不能另起 writer 抢占原生线程。现有 VoiceInputButton 走 Whisper，与本能力不同。

## Goals / Non-Goals

目标为当前官方 Codex Code 会话中的连续双向语音，复用原生线程及代码任务。非目标为声纹克隆、第三方引擎语音、分享/咨询扩权、保存原始音频、改造所有会话为常驻进程。

## Decisions

### 对象与交互

适用 OBJ-01、NAV-01、CTX-01、DENS-01、FEED-01、AI-01、EVID-01、CTRL-01，无例外。对象为已绑定 Forge sessionId，对应既有 sdkSessionId；输入栏紧凑按钮打开原位语音控制区，不新增导航或项目选择。保留文字草稿，停止/失败后焦点回入口。窄屏控制区可换行，按钮可键盘操作，状态区有可访问标签。

### 协议与层次

采用当前依赖 @openai/codex 0.153.4 的生成协议：thread/realtime/start（outputModality=audio，transport=webrtc+sdp）、thread/realtime/sdp、transcript/delta、transcript/done、error、closed、stop。浏览器通过 WebRTC 原生媒体流播放音频，不引入 STT/TTS 拼接。SDP 只瞬时投递给发起连接，不进入消息回放或日志。

真实账号探测确认需要在线程 config 中设置 `features.realtime_conversation=true`，启动参数显式指定 `version=v3`；默认关闭时返回不支持 realtime，旧 v1/v2 被当前上游拒绝。官方 Codex thread 在创建时预先启用该会话级能力，用户点击语音前不建立媒体连接；历史 text-only thread 若拒绝 realtime，则通过 `thread/fork` 携带完整历史和当前配置生成兼容 thread，并更新同一 Forge session 的原生 thread 标识。该能力不修改用户全局配置。生成协议校验使用 `--experimental`，同时覆盖 `currentTime/read` 的 Unix 秒级返回契约和 fork 配置字段。

语音线程同时设置 `suppress_unstable_features_warning=true`，由入口旁的中文“实验功能”说明承担能力提示，避免把英文全局配置建议混进消息流。该覆盖只属于本次语音调用，不修改用户配置文件，也不屏蔽实际连接错误。

客户端先获取麦克风并建立 offer，再通过既有 send 准入启动语音轮次。Java 的 focused 语音服务验证 Code/official/连接归属，维持连接和 callId 绑定，控制命令只允许 stop/heartbeat。Sidecar focused realtime 模块维持启动与活动句柄；runCodexTurn 沿用既有权限和 MCP 配置，runCodexAppServerTurn 的文字分支不变，语音分支启动 realtime 并复用原生工具事件翻译。

嵌入业务系统的胶囊 WebSocket 仍使用显式命令白名单；除启动语音所复用的 `send` 外，必须允许 `voiceControl` 穿过胶囊边界，否则浏览器 10 秒心跳会被误判为越权并以 1008 关闭整个会话。该白名单只开放消息类型，`SessionVoiceService` 继续校验 action 仅为 stop/heartbeat、session/call 标识和当前连接 owner，不能借此扩大咨询会话的执行权限。

准入消息显式携带 voiceCallId；普通文字轮次不会消费预备语音，取消或过期的语音轮次直接失败，不能回退为文字重放。普通 result 只有通过当前 Forge turnId 校验后才能结束通话；语音信令额外以 callId 隔离。

### 语音消息接入

语音转写通过 useVoiceTransport 按活动 callId 过滤，由 focused transcript assembler 按角色维护当前句的稳定消息 ID。delta 更新同一 ChatItem，done 使用完整文本替换；下一句新建气泡。useClaudeChatSocket 复用 items 和原有 MessageList 渲染，NativeVoiceControl 仅承担通话操作与错误反馈。普通 assistantDelta 不得追加到语音气泡，userMessage 的 SDK uuid 不得误绑语音转写。停止、失败、切换或开始新通话会清理句级组装状态，已渲染消息在当前视图保留。此修复不增加历史存储，刷新后的记录仍由原生线程历史决定。

### 生命周期与恢复

跨设备接管采用同一会话最后到达服务端的合法连接请求优先：Java 校验能力和规划后替换音频 owner，向旧 owner 发送 closed 与“语音已转移到另一设备”，保留聊天连接和代码任务。sidecar 在同一原生线程串行关闭和协商音频，新请求使尚未完成的旧请求失效；旧 callId 的控制、错误和关闭不能影响新 owner。接管同时覆盖正在听取语音但没有代码轮次的情况，停止旧音频前保留线程。网络、设备权限或上游协商失败仍明确报错。接管只由用户点击触发，旧设备不自动争抢连接。

刷新恢复：useVoiceRecovery 仅在服务端确认语音连接成功后，记住按 Forge sessionId 隔离的恢复提示，不保存 SDP、音频或凭据；首次协商失败不得显示“重新连接”。点击立即协商音频；不再预约到代码任务结束。运行中携带 voice 的既有 send 请求进入 SessionVoiceService.reconnect，复用会话锁、规划可写性和官方 Code eligibility；不进入 startTurn、队列或用户消息确认。Java 校验后绑定最新请求的浏览器连接，并通知旧 owner 停止本地媒体。sidecar 的 voiceReconnect 查找同一 CodexRealtimeCall 和 request/threadId，串行等待旧 stop 请求及 closed 通知后启动新 WebRTC transport；等待有界，失败只发新 callId 的 voiceEvent/error。重连期间 completeNativeTurn 保留同一 app-server，成功后继续正常音频生命周期。旧 callId 的控制不能操作新音频；连接在协商期间取消同样阻止迟到启动。原先预约方案由本次用户明确要求替代。所有 idle/connecting/connected/error 均以真实媒体状态为准。

协议证据：2026-09-13 重新读取 [官方 App Server 文档](https://developers.openai.com/codex/app-server/) 并生成本机锁定 Codex 0.153.4 实验类型。start/stop 以 threadId 为作用域；closed 通知没有音频 sessionId，因此必须等待旧 closed 再创建新音频，不能仅换前端 callId 来隔离旧上游通知。真实账号的运行中重连仍须端到端验收，单元测试不替代该证据。

UI 状态 idle → connecting → connected/muted → idle；任意失败进入 error，可重试。每次启动有唯一 callId，过期事件不作用到新通话。获取设备等待期间可以取消；迟到授权取得的 track 必须立即释放。页面切换、socket 断线、挂起和退出停止本地媒体；服务端连接解绑和有限心跳租约兜底结束 realtime。

语音会话占用一个 Forge 轮次，可容纳多个 native turn。native turn/completed 在音频会话活跃时不释放 app-server；每个 native turn 重新初始化完成门闩。结束通话先 stop realtime，已运行代码继续，等其完成后才发 Forge result 并释放 writer。语音启动不自动降级 SDK，不自动重放。开始时已有文字轮次则提示等待；通话内文字可通过 realtime appendText 补充，显式携带 user 角色。

### 重启后语音线程失效的恢复修正

适用 OBJ-01、CTX-01、FEED-01、EVID-01、CTRL-01、IDEM-01，无例外。对象仍为当前 Forge sessionId；使用原位语音入口，不新增页面或复制会话。恢复提示只是浏览器意图，不能证明服务端线程仍存活。Sidecar 的 calls Map 是进程内对象，重启后丢失是正常生命周期；旧页面一直提示“恢复语音”且重复请求旧线程才是本次缺陷。

找不到句柄、句柄已销毁或不能重连时，Sidecar 返回同一 callId 的 voiceEvent/error，并补充 VOICE_THREAD_ENDED，不创建替代代码任务。Java 既有瞬时事件透传不变。前端同时识别旧版本两条确定性错误文本，以兼容当前运行版本；网络、关闭超时和上游协商错误不作为线程结束。

确认线程失效后释放本地媒体，把按标签页、会话隔离的恢复标记改为 expired，入口显示“重新开启语音”。任务仍忙时禁止该新建动作并说明等待原因；任务结束后开放按钮，但不会自动录音。点击沿用既有 send 准入及原会话上下文，成功连接后恢复正常提示；拒绝、未知状态和当前任务仍由原服务端门禁保护。刷新保留 expired，切换其他会话不继承旧错误；新建协商、显式结束及成功连接更新提示。不保存音频、SDP 或凭据，不尝试重建消失的进程或重放代码任务。

定向组件回归覆盖失效后的释放、提示持久化、运行中拒绝、结束后显式启动、旧错误兼容和连接成功；沿用已有键盘/焦点与窄屏控件，真实手机录音及重启恢复仍须运行验收。此修正保持现有职责与执行生命周期契约，无整体架构变更。

### Evidence baseline

- [OpenAI App Server](https://developers.openai.com/codex/app-server)：自定义客户端协议集成，2026-09-13 已读取；语音细节以本机锁定依赖生成类型为准。
- [MDN getUserMedia](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)：安全上下文、设备授权与失败语义，2026-09-13 已读取。
- [MDN AudioWorklet](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet)：PCM 方案候选；本次选择 WebRTC 直接媒体以减少手动重采样、缓冲和回声处理。

## Risks / Trade-offs

- 实验协议和账号可用性 → schema 检查及真实启动探测；失败如实展示，禁止假称语音已接通。
- 若 Codex 上游 `realtime/calls` 返回 404，视为当前账号或服务暂不可用，不对同一请求自动重试或改写内部 URL。语音错误区使用简短原因和文字会话恢复路径，避免在手机端显示上游请求 URL、请求 ID；适用 FEED-01、EVID-01、CTRL-01。该提示不代表账号永久失去语音资格，实际恢复仍以成功的音频连接为准。
- 多轮执行与 writer 生命周期 → 对语音停止、native turn 收口、启动失败和跨线程事件提供回归测试。
- 断网、浏览器后台与权限拒绝 → 本地立即清理、连接归属和心跳租约；不自动恢复录音。
- SDP/媒体敏感且高频 → WebRTC 音频不经过消息历史，SDP 不存库、不回放、不输出调试日志。

## Migration Plan

无 DDL。构建 frontend、sidecar、受影响后端和宿主；通过 Forge static/runtime 并实际重启验收，前后端及 sidecar 观察至少 60 秒。回滚本次源码提交并重建即可，既有文字历史保持兼容。

## Open Questions

当前账号已通过原生 realtime v3 连接验证；无未决业务选择。实验协议与其他账号可用性仍需升级时重新验收。

## Verification

2026-09-13 验收记录：

- 前端 116 项测试、typecheck/build 通过；sidecar 194 项测试及 11 类 app-server 服务端请求/实验语音 schema 校验通过。
- 后端受影响模块 397 项测试中 396 通过、1 项跳过，无失败；宿主装配构建通过。
- Forge CLI 全量质量门禁返回 PASSED，9 个运行场景通过。`executedCheckers` 为空，不能视为执行了静态 checker；静态证据来自上述实际构建、类型检查和测试。
- 浏览器原生 WebRTC 探测已连接并收到音频 track；登录后的实际会话验证麦克风获取、实时字幕、静音、取消、重连、挂断和焦点恢复。390px 窄屏及桌面入口已检查。
- 通话中通过文字补充触发 Codex 只读测试文件，原生代码轮次返回 `native-voice-check-42`，语音字幕随后返回该结果，代码完成后通话继续。多轮收口及执行中挂断边界另有单元测试。未进行人工听感评定；实时语音曾先给出不准确的口头结果，随后按代码结果纠正，不能把口头回复作为工具执行证据。
- 英文实验功能警告在新通话中不再出现，中文实验提示仍可见，实际错误保留。
- 最终开发模式宿主于 09:49:20 启动：Java PID 87200、API 18080，sidecar PID 70744、端口 18890；前端 HTTPS 5173。最终完整服务观察 67 秒，进程身份不变、主服务重启次数均为 0、HTTP 200，当前启动日志无致命异常。既有微信辅助服务未就绪、Ollama 嵌入回填不可达，未作为本次语音验收通过项。
- 共享治理记录工具因既有未跟踪 `.codex-work/node_modules/.modules.yaml` 越界链接返回 `PATH_SYMLINK`，未取得共享治理 PASS；未修改该无关链接。项目 Forge 门禁独立执行。
