## 实施和验证

- [x] 接入独立创建模式、四个引擎的选择和原生历史聚合，保留普通会话路径。
- [x] 验证跨段分页、刷新、记录暂不可读、无空跑轮次及既有普通会话回归。Java 定向用例 22 项、前端定向用例 77 项、Sidecar 定向用例 37 项通过。SQLite 临时库验证有序引用及去重。
- [ ] 使用目标版本和真实引擎账号走一轮 Codex → Claude Code → Antigravity → DeepSeek Harness → Codex，核对前文、来源与刷新。

临时工作区的真实适配器验证通过 Codex 首次与切回、DeepSeek Harness 默认工作区权限下的执行及原生日志回读。Claude Code 返回认证错误，Antigravity 拒绝当前网络出口地区。运行中的 Forge 尚未加载本次改动，桌面及手机浏览器端到端验收待完成。
