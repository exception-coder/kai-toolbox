## Implementation
- [x] Inspect existing recovery, ownership, draft, workflow and resource boundaries.
- [x] Implement desktop conversation workspace, own recent recovery, explicit new/continue and nonblocking date reminder.
- [x] Implement bounded source references, current workflow assembly and idempotent continuation creation.
- [x] Verify frontend targeted cases, typecheck and feature boundaries.
- [x] Verify Java ownership, replay, excerpt SQL and host assembly.
- [x] Finish temporary-output Vite production bundling.
- [x] Complete quality gate and scoped delivery review; commit/push evidence is the actual Git record.

## Verification evidence (2026-10-19)
- Frontend: 21 page recovery/navigation cases plus 9 date, request identity and announcement cases passed. Typecheck exit 0; 60 menu permissions and feature boundaries passed, no new private imports.
- Java: 32 targeted cases across access, continuation, session HTTP and source routing passed. The new HTTP fixture initially lacked GlobalExceptionHandler; it was corrected and its two cases passed on rerun. The other 30 successful cases had unchanged inputs and were reused. Real SQLite exercised bounded excerpts and session filtering; a locked historical native-library cleanup warning did not prevent these cases passing.
- Host: all 41 reactor modules packaged with `-Dskip.frontend=true -DskipTests`, exit 0. This verifies host assembly, not a new application startup or frontend embedding.
- Quality CLI: JSON status PASSED, process exit 0; executedCheckers is empty, and nine existing API runtime probes passed. These probes do not cover the new consultation endpoints or new model session.
- Frontend output stays in TEMP and does not publish the Assistant SDK or replace the running frontend. The first build was stopped under memory pressure; the 2048 MiB attempt exhausted its heap. The final build passed in 5m11s with 6423 transformed modules, a 3072 MiB heap, no minification and no compressed-size report.
- Read-only managed status: backend/frontend and enabled auxiliary services ready, restart counts 0. No service restart or deployment was initiated. New target runtime smoke, model continuity and stability observation remain pending below.

## Pending runtime acceptance
- [ ] Real desktop browser, keyboard, focus and long/short-height review (browser access unavailable in this session).
- [ ] New target backend deployment, actual model continuation, HTTP smoke and 60-second stability observation after fresh user restart confirmation.

## 桌面布局纠正（2026-10-19）

- [x] 默认有边距800px会话/草稿/归档面板，保留画布；显式展开与还原只调整尺寸。设置按需挂载为纵向菜单，移除图谱状态的重复返回动作。
- [x] 桌面内联追问与主题背景、表面、边框一致，手机继续复用原紧凑输入与编辑层；修正Tailwind独立translate造成首问面板偏出画布。
- [x] 37项定向测试通过，覆盖桌面展开、设置关闭恢复、原会话与草稿、内联追问和项目配置；初次旧用例仍按常驻工具栏/隐藏画布断言，已按当前行为修正；发现项目更新测试的异步通知竞态，等待缓存通知后通过。npm run typecheck退出0（菜单目录与架构边界同时通过）；OpenSpec严格校验通过；质量门禁PASSED/exit 0，仅9项既有API、无静态checker，不作为新UI运行证据。
- [ ] 浏览器完整验收：现有本机页面已观察到单一顶部栏和800px首问面板，但历史咨询加载失败，后续CDP多次超时；未取得实际对话输入区、更多菜单、长短屏和手机完整视觉证据。未触发服务重启或发布，仍待真实环境复核。

## 会话切换提醒堆叠修正（2026-10-20）

- 原因：同一父容器内的跨天提醒和对话组件都用原始sessionId作React key；历史详情也存在相同身份碰撞风险。切换后React可能保留旧提醒，而不是正常卸载替换。
- [x] 提醒、对话和历史详情的key分别按组件职责加前缀，保留原会话ID及草稿缓存身份，不改变咨询、归档或后端协议。
- [x] 新增历史会话连续六次往返切换的回归：修复前从1条提醒堆成2条而失败；修复后要求始终只有1条提醒、1个对话且无重复key警告。
- [x] 27项定向回归通过，包含历史会话六次往返切换且提醒/对话数量不增长；质量门禁JSON PASSED、退出0，实际执行9项既有API、无静态checker。修复前后失败/成功日志保留于本地Git目录，不纳入源码。未触发服务重启、发布或新版本浏览器运行验收。
- [x] npm run typecheck最终退出0，菜单目录和架构边界通过；首轮发现新增用例误用了Testing Library不支持的exact选项，移除后重跑类型检查及该回归均通过。无架构契约影响。

## 专注咨询与可选图谱（2026-12-02）

- [x] 桌面以对话为默认视图。图谱可收起、分栏或扩大探索，栏宽可拖动或用键盘调整，同一账号在本机恢复上次视图与栏宽。顶栏提供新建、历史、图谱、更多。
- [x] 会话标题、匹配系统与归档状态收在摘要，聊天独立滚动，输入框从单行起步。业务依据与评价按需展开。桌面历史从左侧打开，近期升级和含待确认数量的需求清单从更多进入。
- [x] 业务咨询前端 171 项用例通过，需求清单后台 5 项用例通过。项目质量门禁返回 PASSED（退出 0），实际运行现有 API 健康检查。
- [x] 在独立构建的真实页面组件上使用 Chromium 和模拟会话数据验证：1440px 桌面的专注、分栏、指针及键盘调整、选择系统、缩放、全屏、切换保留草稿与阅读位置、刷新恢复布局、抽屉与焦点返回；390px 手机可切换咨询和图谱。单行和多行输入高度另在 1450px 和 560px 下验证。
- [ ] 目标 Forge 实例加载后，再用真实账号与历史咨询复核。本次未触发部署或重启。

## 从回复分叉

- [x] 移除跨日提示动作，在有原生锚点的完整 Codex 回复下复用分叉。新咨询登记后打开，保留原咨询与草稿。
- [x] 定向验证覆盖轮次锚点持久化、咨询归属和账号检查、分叉结果打开及历史切换。前端 46 项通过，TypeScript、后端专项及 OpenSpec strict 通过。
- [ ] 部署后在桌面和手机使用真实 Codex 会话验收分叉及继续提问。当前预览入口仅准备，尚未加载本次代码。

## 分叉后的历史呈现

- 运行实例 3936152c 经浏览器点击成功创建原生线程和咨询记录。Codex 原生读取返回截至所选轮次的历史，分支文件以父线程引用持久化。Forge 页面因只读取分支文件而缺少继承消息。
- [x] 保存咨询分支的问答前缀，并以原生轮次切点限制范围。继续答疑使用 Codex 创建的实际分支线程。
- [ ] 部署后复验浏览器历史与后续提问。

## 粘贴长文本

- [x] 首问和追问复用共享输入框，可折叠及展开长文本与剪贴板 Markdown。超过提问正文上限的粘贴走现有 Markdown 附件流程。
- [ ] 部署后验收实际桌面及手机粘贴。

## 最近会话侧栏贴合

- [x] 最近会话开关固定在桌面标题旁。展开时侧栏贴合正文，收起时正文使用释放的宽度。完整历史保留独立入口。
- [x] 隔离 Chrome 在 1366×768 和 1920×980 验证布局。笔记本侧栏与正文边缘重合，收起后正文增宽 240 像素，草稿和开关焦点保留，历史抽屉可正常打开。31 项定向测试、类型检查、生产构建及 OpenSpec strict 通过。
- [ ] 目标实例加载新版后复验。

## 会话摘要操作对齐

- [x] 对齐桌面系统纠正和个人账号入口，系统图谱统一从工作区顶栏或移动端顶部视图打开。
- [x] 49 项业务咨询定向测试通过，OpenSpec strict 通过。质量门禁仅运行已有 API 探测。
- [ ] 用目标制品复验账号与纠正面板展开、桌面图谱和手机顶部图谱入口。
