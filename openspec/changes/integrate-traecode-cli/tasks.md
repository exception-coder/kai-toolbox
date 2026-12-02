## Implementation

- [x] 增加 Trae 独立引擎身份、CLI 版本探针、会话绑定与保守权限映射。
- [x] 增加前端目录/状态入口与 Java 端准入，未安装时不可选择。
- [x] Sidecar 256 项通过、1 项跳过；前端 typecheck/build 与引擎目录专项测试、Java 21 宿主测试、OpenSpec 严格校验及 Forge 门禁通过（门禁运行场景仅针对当前运行版本，非新 Trae 引擎）。
- [x] 用户安装官方 CLI；核验实际 `traex.exe --version` 为 `0.206.1`、`exec resume` 帮助和当前 `login status` 为未登录，修正适配器与恢复文档。
- 2026-12-02 已取消后续接入与登录验收。本机 public edition 0.206.1 仅提供第三方模型 Key 时在发送请求前要求企业认证。按用户要求停止主动探测和新引擎选择，保留历史会话身份。
