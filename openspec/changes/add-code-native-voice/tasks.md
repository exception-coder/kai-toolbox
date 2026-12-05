# 原生语音任务

## 普通听写麦克风无法点击复查（2026-11-03）

- [x] 只读确认本地 Forge `/api/claude-chat/sessions/8c978d51-0754-4ef9-8f6a-04febc840ca0/dictation/available` 返回 404，正文为 `No static resource .../dictation/available`，说明运行后端尚无该路由。不是上游 realtime 接口的 404，也不是 Whisper 可用性判断。
- [x] 核对 Codex 使用独立原生可用性分支；状态失败时增加手机可点击说明与手动重新检查，不启动录音、转写或发送，不回退 Whisper。保留锁定会话、浏览器录音支持及服务就绪检查。
- [x] 完成最终定向验证、宿主编译与交付记录。
- [ ] 用户确认本次后端/Sidecar 重启后加载新路由，继续实际运行与手机听写验收。

运行基线仍为 backend 50144、frontend 157436、studio 136208，均 ready、重启次数 0。先前听写实现已有控制器、Sidecar 编译及独立账号/合成音频证据，但未获本次重启确认，不据此宣称 HTTP 听写已启用。手机浏览器本身的录音权限及编解码仍需真机验证，不能仅凭接口缺失排除同时存在的设备限制。

本次 6 项 VoiceInputButton 回归通过，包括旧 Whisper unavailable 时仍启用原生 Codex 分支，以及服务未加载时的触屏说明、显式重新检查和不录音/不发送/不回退。`mvn -pl toolbox-starter -am test -Dtest=CodexDictationControllerTest -Dsurefire.failIfNoSpecifiedTests=false` exit 0，40 模块宿主编译通过，实际执行控制器 4 项测试（不是全仓测试）。前端 typecheck、菜单与边界检查及隔离 Vite 生产构建退出码 0，保留既有大分块提示；OpenSpec strict 通过。Forge CLI 门禁 JSON 为 PASSED、退出码 0，实际执行既有 9 项 API、executedCheckers 为空，不覆盖新听写接口。

编译后复查路由仍为本地 404，服务 PID 和重启次数未变，证明仅完成构建不能激活该接口。此修复的后端启用、端到端识别和稳定运行验收仍等待本次重启许可，不以预览准备代替音频验收。

## 本次修正：重启后的失效恢复提示（2026-10-31）

- [x] 定位进程内语音句柄丢失与浏览器恢复标记残留的差异；不改变代码任务状态。
- [x] 区分 VOICE_THREAD_ENDED 与临时错误，兼容旧 Sidecar 文案，持久化失效提示并提供原位重新开启。
- [x] 完成前端与 Sidecar 定向回归、类型/构建、OpenSpec 与项目质量检查，记录范围并提交。
- [ ] 经本次用户确认后激活新 Sidecar，完成真实手机音频和重启恢复验收；当前未获得本次重启许可。

上述条目仅属于本次修正，以下为原能力历史任务与证据，不表示本次已执行真实音频验收。

本次验证：前端既有 5 文件共 31 项通过，仅为终态错误码与旧版文案补充 2 个组件回归案例；Sidecar 既有 15 项生命周期回归通过，复用缺失线程案例核对新错误码。`npm run typecheck` 通过，60 个菜单一致且无新前端边界违规；`npx vite build --logLevel warn` 通过（59.45 秒），保留既有大 chunk 和混合导入提示。Sidecar 完整 TypeScript 编译到隔离目录 `.dist-stage-voice-recovery` 通过，没有替换正在运行的 dist。OpenSpec strict 与 Git diff 检查通过；项目质量入口 status=PASSED、exit 0、executedCheckers 为空、9 个既有 API 探针通过，不能作为语音修复运行证据。

未改 Java、宿主装配或数据库，未执行无关全量测试，无整体架构影响。本次没有重启、重新录音或真实浏览器检查；原 Forge 浏览器访问权限限制仍未绕过。新 Sidecar 版本未激活，手机/桌面预览入口只供后续本人登录检查，不代表新代码已加载或真实音频已恢复。

## 1. Protocol and lifecycle

- [x] 1.1 Implement sidecar native realtime lifecycle on the existing thread and verify multi-turn, stop and error boundaries (design: 协议与层次、生命周期与恢复).
- [x] 1.3 Make ordinary official Codex threads realtime-ready, fork legacy text-only history on capability rejection, and only expose recovery after confirmed connection.
- [x] 1.2 Implement Java connection-owned voice negotiation/control without replaying SDP; verify unsupported, stale and disconnect cases.
- [x] 1.4 Allow validated voice lease controls through the embedded capsule boundary so heartbeat does not close the relay WebSocket.

## 2. Conversation UI

- [x] 2.1 Add reusable WebRTC voice control to Code conversation, retaining drafts and handling permission denial, mute, cancel, reconnect and cleanup.
- [x] 2.2 Verify desktop/mobile render and keyboard/failure recovery in a real browser.

## 3. Delivery

- [x] 3.1 Pass affected tests, frontend/sidecar builds and assembled backend build; execute Forge static/runtime quality gate.
- [x] 3.2 Verify actual native voice startup and audio round trip, restart target services and observe stable identity/HTTP/logs for at least 60 seconds.
- [x] 3.3 Synchronize usage documentation and specs as supported by evidence, review scoped diff and commit verified changes.

## 4. Transcript placement correction

- [x] 4.1 Route both transcript roles into existing chat bubbles, preserving utterance order, final corrections, call isolation and native output boundaries (design: 语音消息接入; scenario: Speech appears in the existing conversation).
- [ ] 4.2 Run transcript and transport regressions, frontend checks and Forge verification; verify the actual browser when access is available.

## 5. Refresh recovery

The deferred-start behavior below was superseded by the user's explicit request for immediate mid-task audio reconnection; retain its evidence as prior validation only.

- [x] 5.1 Preserve per-session recovery hints and allow cancellable voice requests during an active code task, without interrupting that task or automatically capturing on reload (design: 生命周期与恢复; scenario: Refresh or request voice while code is running).
- [ ] 5.2 Verify refresh, resume, cancellation, session isolation, disconnection, visibility and denied media paths; run frontend build and Forge checks, then perform available runtime acceptance.

## 6. Immediate audio reconnection

- [x] 6.1 Reconnect audio on the existing live native thread, preserving the running task and handling close/reconnect/completion/cancel races (design: 生命周期与恢复; scenario: Refresh and reconnect while code is running).
- [x] 6.2 Route running-session voice offers through owner-validated Java/sidecar reconnection without startTurn or code-task error side effects.
- [ ] 6.3 Remove deferred UI start, update user guidance, run frontend/sidecar/backend and host validation, register the changed WS contract, and complete available runtime acceptance.

## 7. Explicit device takeover

2026-10-04 上游 404 诊断：手机截图中的请求为 Codex App Server 实验语音发往 `chatgpt.com/backend-api/codex/realtime/calls`，与 OpenAI Codex 官方仓库 #17495 报告的 404 相同；Forge 没有构造该 URL。前端已将该特定失败映射为简短上游不可用提示，不显示请求 URL/ID，也不引导立即重试。定向 15 项测试、typecheck、完整 build 和 Forge 质量门禁通过；门禁的 9 个现有 API 探针未覆盖语音。真实账号音频往返、手机页面验收和上游恢复尚未验证；此项不能标记原生语音已修复。

- [x] 7.1 Replace the live audio owner after eligibility validation; notify the displaced browser, serialize native negotiations and let the latest explicit request supersede older attempts.
- [x] 7.2 Verify idle listening, running code, successive takeovers, cancellation, stale controls and visible local media release; update builds and runtime evidence.
- [ ] 7.3 Activate the new runtime and complete real desktop/phone audio acceptance before delivery; browser access to localhost:5173 remains denied by the saved user permission setting.

Takeover evidence (2026-09-13): sidecar schema checks and 203 tests passed, including 15 voice lifecycle tests and takeover after a previous device has already entered SDP negotiation. Eight Java SessionVoiceService tests passed with Java 21, covering latest ownership, rejected eligibility, displaced-owner notification and ignored stale controls. The frontend suite passed 133 tests; the final mode-picker/workspace rerun passed 10 tests after correcting an unsupported test-query type option. Typecheck and full frontend build passed. Current host assembly passed with frontend embedding skipped; the dev frontend was built separately. Newly compiled sidecar on 18891 and assembled host on 18091 each passed isolated 60-second observations; the host returned HTTP 200 at seven samples from 18:15:33 to 18:16:33 UTC and had an empty error log. Owned test processes were stopped and test ports were clear afterward. Forge CLI returned PASSED, zero executed static checkers and nine existing-runtime API probes (not voice acceptance). A new affected-API registration attempt for device takeover returned `user rejected MCP tool call`; registration remains incomplete. Browser access was retried after the user's new instruction to operate and explicitly denied by the saved localhost:5173 permission setting. Online sidecar dist promotion/activation, real audio takeover and browser verification remain pending, so no completed-delivery commit is claimed.

Immediate reconnection evidence (2026-09-13): frontend chat suite passed 130 tests in 37 files; typecheck and full frontend build passed. With the configured Java 21, `mvn -pl tools/tool-claude-chat -am test -q` passed (400 reported, zero failures/errors, one skipped; seven SessionVoiceService tests). The assembled host passed `mvn -pl toolbox-starter -am package "-Dskip.frontend=true" "-DskipTests" -q`; frontend output was separately verified and this host check does not claim refreshed embedded assets. Sidecar schema checks and 201 tests passed, including close timeout and failed negotiation retry. Its full TypeScript compile passed, but `npm run build` refused dist promotion because the existing service still listens on 18890; that live service was preserved. An isolated instance of the compiled sidecar on 18891 passed reconnect-error/session-state WS probes and seven samples over 60 seconds, with no code task created. Forge CLI returned PASSED with zero executed static checkers and nine API-RUNTIME-001 scenarios against the existing runtime; these do not validate the new audio path. `register_affected_apis` was attempted for GET `/api/claude-chat/ws` and returned `user rejected MCP tool call`; registration remains incomplete. Real-browser/audio acceptance remains unavailable after the prior browser permission denial. Live activation, affected-API registration and end-to-end audio acceptance remain open; no commit or completed delivery is claimed.

The newly assembled host also passed isolated startup on 18091 with a separate home/database, ApplicationReadyEvent evidence and seven HTTP 200 `/api/tools` samples over 60 seconds (17:45:50–17:46:50 UTC); its error log was empty. The owned test process was then stopped. This proves current backend assembly/startup, not an actual account's audio reconnect. Existing Forge backend/frontend remain ready at PIDs 76188/80280, zero restarts; unrelated WeChat helper remains waiting for restart. OpenSpec strict validation and `git diff --check` passed. No live service replacement was performed because dist promotion is protected while the active task uses the current sidecar.

### Prior correction evidence

Refresh correction evidence (2026-09-13): the supplied screenshot shows a disconnected local voice UI and a still-running code task. Source confirms browser disconnection stops only audio, while the button previously disabled all starts during `chat.running`. `NativeVoiceControl.test.tsx` now passes 10 component/media-boundary tests, including remount recovery, deferred start exactly once, cancellation/focus, session switch, socket loss, hidden page, denied microphone and changed eligibility. The broader chat suite passed 129 tests before the final focus refinement; the latest focused run passed all 10 recovery tests afterward. Typecheck and the full frontend build passed; Vite built the final component after that refinement. Forge CLI returned staticStatus/runtimeStatus PASSED with zero executed static checkers and nine API-RUNTIME-001 scenarios. At 10:12 and 10:15 the backend/frontend PIDs remained 76188/80280 with zero restarts and ready status; the nine API checks returned HTTP 200 at both ends. The existing WeChat helper is not ready and is outside this correction. No backend contracts, database scripts or service restarts were changed. Browser permission denial still prevents live refresh/audio acceptance; supplied screenshot plus component tests do not establish a new real audio round trip. Task 5.2 remains open and changes remain uncommitted for that acceptance.

2026-09-13 correction evidence: `npm test -- src/features/claude-chat --maxWorkers=2` passed all 120 tests across 36 files; the initial concurrent run timed out in the existing public runtime import test, which passed both alone and in the bounded-concurrency suite without changing its timeout. `npm run typecheck` and `npm run build` passed. Forge CLI `./scripts/forge-quality.ps1 verify -Project . -Format json` returned staticStatus/runtimeStatus PASSED, with no executed static checkers and nine API-RUNTIME-001 scenarios; these API checks do not cover voice bubbles. Browser access to the existing localhost page was denied by the browser permission policy, so the actual screen and new voice round trip remain unverified. No service restart was requested for this frontend-only correction. Task 4.2 remains open and this correction is not committed pending that acceptance; previous section 3 evidence belongs to the earlier native voice implementation.

## Codex 普通听写（2026-11-02）

- [x] 实现独立账号听写通道、会话访问校验及草稿回填，保持双向通话和其他引擎转写。
- [x] 完成前端、Sidecar、Java 定向验证及宿主装配、项目质量检查，记录已验证和未验证边界并提交。
- [ ] [MANUAL_CONFIRMATION] 用户明确确认本次重启后激活 Java/Sidecar，验收手机真实听写及稳定性；已验证原生账号握手和合成语音识别，不宣称已上线。

本次证据：Sidecar 隔离目录完整 TypeScript 编译通过，5 项听写协议/账号/限额回归及既有 15 项实时通话生命周期回归通过。Java `CodexDictationControllerTest` 4 项通过；`mvn -pl toolbox-starter -am package -Dskip.frontend=true -DskipTests -q` exit 0，宿主包含更新后的 tool-claude-chat 模块，模块 jar 含新增控制器。此宿主装配未更新嵌入前端，在线模式为独立 static 前端。

前端 4 文件定向验证共 36 项：首次 35 项通过，既有“手机站点预览”用例因弹窗未及时出现失败；未改断言、未放宽等待条件，单独复跑该用例通过（其余 27 项为过滤跳过，不另记通过）。最终 `npm run typecheck` 通过，59 项菜单一致、无新模块边界违规；最终源码 Vite 隔离目录生产构建通过（1 分 18 秒），保留既有混合导入与大 chunk 提示。OpenSpec strict 和 diff 检查通过。项目统一质量入口 JSON status/staticStatus/runtimeStatus=PASSED、exit 0，executedCheckers 为空，9 项既有 API 探针通过；它们不覆盖新听写 API。

真实上游验证使用 Windows 本机合成的 16kHz 单声道 PCM16 样本，未访问用户麦克风；经当前默认 Codex ChatGPT 登录和独立听写流返回完整 `Forge dictation verification. One two three.`。没有创建、续接或启动原生代码线程。协议兼容证据来自本机桌面 26.1027.3384.0 与 CLI 0.162.1，客户端内部协议不保证上游长期兼容。真实手机录音、浏览器解码/权限和端到端 HTTP/Sidecar 新运行版本仍未验证；既有浏览器访问限制未绕过。手机/桌面预览入口为 WAITING_VIEWER_AUTH，仅表示入口可打开。未重启、未推送、无数据库变更。

功能提交 `c53f6d21` 后，既有前端守护器自动构建并发布 static 版本 `390c3db51ca2ed9770535373`，CLI 元数据指向该提交及 frontend tree `bf370ef53418e3ee39b83e0e4d4a6911f7d7d653`。实际页面、入口与 ChatControlWorkspace 资源均 HTTP 200，线上聊天 chunk 包含原生听写的会话绑定；日志保留既有构建提示，无本次构建失败。21:34:27–21:36:05 连续观察 98.6 秒，前端版本不变，页面和后端 `/api/tools` 均 HTTP 200，backend/frontend/studio PID 分别为 50144/157436/136208，ready 且重启次数始终为 0。此为前端发布与现有服务稳定证据，不能代表新 Java/Sidecar 已加载：运行 Sidecar dist 尚无听写模块，后端/Sidecar 仍待用户本次重启确认，完整手机听写验收未完成。当前听写 API 未加载时，前端明确提示更新后端，不回退到 Whisper。

- [x] 区分原生听写无识别内容与上游故障。无语音结果返回 HTTP 422，录音期间显示每段 120 秒上限，上游故障仍保留诊断状态。
- [ ] 部署后使用真实麦克风复验有声与无识别内容两条路径。

## Vibe Coding 网页通话入口

- [x] 桌面和手机在官方 Codex 开发会话的输入区提供电话快捷入口。复用原语音控制，通话和普通录音输入互斥。
- [x] 73 项前端定向测试和类型检查通过，覆盖手机及桌面入口、麦克风拒绝和引擎边界。OpenSpec 严格校验通过，Forge 门禁通过，在线探测只覆盖现有服务的通用 API。
- [ ] 目标版本加载后，用真实账号和麦克风核对双向音频。桌面与手机预览待登录。
