# 实施与验证

- [x] 1.1 实现用户身份参数、持久会话映射、幂等与串行保护，保持无状态兼容。
- [x] 1.2 原生 Codex 续接、固定指令通道、SDK 来源标题和消息动作合同。
- [x] 1.3 SDK、协议、架构及图解同步，说明接入方每日归并方法。
- [x] 1.4 定向验证隔离、续接、忙碌、失败恢复、闲聊和兼容，运行适用质量门禁并提交。
- [x] 1.5 简化连续请求为四个必填字段，保持旧请求校验与幂等，更新 SDK 0.6.1、图文接入说明并定向回归。
- [x] 1.6 去重提示词的通用表达规则，按当前模式装配唯一输出合同，并验证首轮、续接与旧模式兼容。
- [ ] 2.1 [MANUAL_CONFIRMATION] 目标实例加载新版后执行真实模型多轮验收；服务重启需当次确认。

## 2026-11-27 验证证据与边界

- SDK：`npm test` 27 项通过，`npm pack` 生成 0.6.0 安装包，包含协议、接入说明与两张 PNG/SVG 图解。
- Sidecar：TypeScript 编译通过；App Server 生命周期与临时线程清理回归 30 项通过。
- Java 最终结果：执行器 6 项通过、后端 37 项通过，均零失败、零跳过，Maven exit 0。中途曾因并行 Maven 重编译共享目录出现依赖类不可见，改为串行验证；取消用例重复设置 Mockito 行为触发旧回调，已改为 doAnswer。后端完整回归另暴露普通用例共用 1 秒执行期限造成超时，已将普通用例预算改为 30 秒、终态等待 60 秒；超时专项仍显式设置过期 started_at，生产期限和终态断言未放宽。最终串行重跑覆盖身份隔离、服务重建续接、忙碌/未知执行、确认取消与旧协议兼容。
- 原生实测：使用本机已配置账号与模型执行三轮“业务提问 → 闲聊 → 简短追问”，同一 thread 返回 REPLY / IGNORE / REPLY，追问正确接续前文；读取核对标题后删除测试线程。测试输入为合成样例，不代表目标业务事实或已部署 HTTP 链路验收。
- 手动原生复测入口：在 sidecar/claude-agent 下先 `npx tsc --outDir .external-consult-test-dist`，再 `node scripts/verify-external-consult-native.mjs <已配置账号目录> <可用模型>`。不得把账号目录内的凭据加入产物或提交。
- 质量入口 `forge-quality.ps1 verify -Phase all -Project . -Format json` 返回 PASSED、exit 0；executedCheckers 为空，仅 API-RUNTIME-001 检查既有服务 HTTP 200，不能证明新版部署或全部静态检查通过。
- DDL 未核验：prepare_sql_context 返回 DDL_MISSING；资源发现未找到 Forge 数据库绑定。新表依据仓库现有 schema 编写并由隔离 SQLite 用例验证，未执行运行库迁移。
- 未推送、未重启服务；目标实例加载与真实 SDK HTTP 多轮验证保留在 2.1。每日归并由接入方实现，本次没有安装调度或发布知识库。

## 2026-11-27 图文阅读修订

- 主稿改为图解、最小接入及日终归并三段；完整字段与恢复说明移至 `EXTERNAL-USER-REFERENCE.md`。原飞书链接原位更新，旧 WSS 资料保存在下载包，未改变运行合同。
- 两张图改为原生 draw.io 节点、文字、内置 iOS7 图标与正交连线；从同一两页源图通过 draw.io Desktop 31.5.3 导出 PNG/SVG，逐图检查排版，并在副本改字、改连接端点后导出验证可编辑性。
- Markdown 链接、代码围栏、XML 引用及资料包检查通过；`npm pack` 成功且包含参考文档和 draw.io 源图。原飞书主稿 22 个内容块、2 张正文图片已读回，图片下载摘要一致；参考页和附件目录归属已核对。未做在线浏览器视觉验收。
- 本次质量入口 PASSED、exit 0，executedCheckers 为空、API-RUNTIME-001 返回 HTTP 200；没有新增或重跑业务测试，不以该门禁代替图文验收。

## 2026-11-27 连续请求简化

- SDK 0.6.1 连续模式只需 tenantId、externalUserId、requestId、description；旧无状态必填规则与已有完整请求兼容。未提供问题/来源会话编号时返回 null，证据使用 requestId，不伪造业务问题台账。
- SDK 27 项、后端集成 37 项全部通过，零失败/跳过；最小请求与旧请求 TypeScript 类型检查、OpenAPI YAML 解析、OpenSpec strict 验证通过。npm pack 生成 0.6.1，含图解与可编辑源图。
- 本次质量入口 PASSED、exit 0；executedCheckers 为空，仅 API-RUNTIME-001 核对既有 HTTP 200，不代表新版已部署。
- 未推送、未重启；目标实例升级后才能接收四字段请求，真实 SDK HTTP 联调仍在 2.1。
- 飞书原主稿与接口参考已原位更新：主稿 23 个内容块、2 张正文图；参考页 28 个顶层块。图片下载摘要一致，复用可编辑 draw.io；0.6.1 图文资料包已上传原目录。未做在线浏览器视觉验收。

## 2026-11-27 提示词去重

- 通用表达规则继续从随包 consult-plain-writing 单次装配；移除 SDK 连续消息段及候选协议中的重复表达要求。连续模式直接装配最多一条回复的合同，不再先注入无状态 0–8 条再追加覆盖；原消息动作、证据和权限边界保持不变。
- 后端集成 37 项、统一表达 Skill 装配 2 项通过，零失败、零跳过，Maven exit 0。既有用例补充核对首轮/服务重建续接中统一规则与 SDK 约定各一份，规则不混入用户消息，以及旧 FORGE/FORGE_FLEX 合同兼容。
- OpenSpec strict 校验通过；质量入口 PASSED、exit 0，executedCheckers 为空，仅 API-RUNTIME-001 检查既有服务 HTTP 200。没有据此宣称新版已加载或实际模型回答质量已验收。
- 本次保持原指令分层与 API，不改 SDK 参数；未推送、未重启，加载新版后的真实模型验收仍待 2.1。

## 2026-12-01 连续会话带图校验修复

- 两次 ITCS 带图任务均返回了 1.3 JSON，但缺少顶层 `imageObservations`。Forge 在当前带图轮显式提供必填字段与实际图片 ID，并在开发者指令中要求按本轮字段返回真实观察。
- 缺失字段时仍拒绝发布，并在服务端阶段日志记录 `MISSING_IMAGE_OBSERVATIONS`。目标实例加载修复后的真实模型带图回放仍待 2.1。
