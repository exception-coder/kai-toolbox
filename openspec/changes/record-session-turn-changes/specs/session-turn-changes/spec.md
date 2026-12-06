## ADDED Requirements

### Requirement: Persist bounded observations per platform turn
The system SHALL persist a Git baseline before dispatch and a file change observation when a turn settles, keyed by sessionId and platform turnId. Repeated terminal events SHALL NOT replace the snapshot.

#### Scenario: Existing dirty files and new committed changes
- **WHEN** an existing dirty file remains unchanged while another file is edited and committed during a turn
- **THEN** the existing dirty file is excluded and the committed path is recorded with Git endpoints

#### Scenario: Partial capture or missing terminal
- **WHEN** Git is unavailable, limits are exceeded, or no terminal event is received
- **THEN** the record explicitly reports partial capture or an unsettled baseline and does not claim a complete empty change list

### Requirement: Search within the current session
The system SHALL offer paginated read-only file and turn search within the current session and a per-turn entry for new realtime results.

#### Scenario: Shared workspace and historical sessions
- **WHEN** users inspect a turn observation or search old history
- **THEN** the UI states that shared workspace changes are not exclusive contributions, and never fabricates historical records without a baseline

#### Scenario: Query failure and mobile recovery
- **WHEN** retrieval fails or the screen is narrow
- **THEN** the UI provides retry, bounded scrolling, keyboard close and focus recovery without modifying the session draft

### Requirement: 以实际变更支持结构化交付

Forge SHALL 从已记录的轮次 Git 快照呈现受影响目录树、文件状态与分类统计。开发指令 SHALL 要求 Agent 交付业务摘要、实际结构、关键资产与复用理由、配置依赖变化及验证证据。普通局部修改允许简要交付。

#### Scenario: 结构变化收口
- **WHEN** 完整快照观察到结构性路径变化、跨模块、配置、依赖或 SQL 文件变更
- **THEN** Forge 显示待结构审核、实际路径与迁移来源，排除标记为原有改动的统计项

#### Scenario: 人工核对同一快照
- **WHEN** 有权操作原会话的开发者确认已收口的待审核快照
- **THEN** Forge 保存首次确认时间与已认证身份，刷新后可复查，迟到或重复请求不覆盖原回执

#### Scenario: 证据缺口
- **WHEN** 快照未收口或只采集到部分证据
- **THEN** Forge 显示实际状态与已知缺口，且不能确认该快照
