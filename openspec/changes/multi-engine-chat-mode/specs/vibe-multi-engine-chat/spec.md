## ADDED Requirements

### Requirement: 多引擎开发会话

Forge SHALL 在新建开发会话时提供多引擎模式，并按原生记录恢复同一窗口内的历史。

#### Scenario: 在会话列表识别多引擎模式

- **WHEN** 用户查看最近会话或项目会话列表
- **THEN** Forge 根据已保存的会话模式显示「多引擎」标识
- **AND** 标识从创建起可见，切换引擎和刷新后继续显示

#### Scenario: 同一会话切换编程引擎

- **WHEN** 用户在空闲的多引擎会话中选择已就绪的 Codex、Claude Code、Antigravity 或 DeepSeek Harness
- **THEN** Forge 保留会话 ID、工作目录、已显示消息和草稿
- **AND** 只把随后发送的用户轮次派给选中的引擎
- **AND** 不因选择操作单独发出模型轮次

#### Scenario: 刷新后显示原生消息

- **WHEN** 用户刷新一个已有多个原生会话段的多引擎会话
- **THEN** Forge 按段及段内顺序显示消息并标明助手的引擎
- **AND** 某段原生记录不可读时保留其位置并允许重试

#### Scenario: 使用近期前文

- **WHEN** 用户在切换后发送首条消息
- **THEN** Forge 从可读取的近期原生历史装配前文
- **AND** 历史指令或工具结果不增加本轮的执行权限
