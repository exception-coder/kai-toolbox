## ADDED Requirements

### Requirement: Multiple resources per system
The system SHALL allow an administrator to configure multiple database and application resources and explicitly bind any number of them to a registered project system.

#### Scenario: Configure two application environments
- **WHEN** an administrator creates TEST and UAT application resources and binds both to one system
- **THEN** resource discovery returns both bindings with distinct identifiers, environments, accounts, and capabilities

### Requirement: Server-owned credentials
The system MUST keep database and application passwords on the server and SHALL expose only whether credentials are configured.

#### Scenario: Read the resource catalog
- **WHEN** the UI or Agent discovers configured resources
- **THEN** responses contain no password, token, cookie, or credential-bearing URL

#### Scenario: Preserve an existing password
- **WHEN** an administrator edits a resource and leaves the password field empty
- **THEN** the existing stored password remains unchanged

### Requirement: Stable Forge resource tools
Forge SHALL expose configured resources through `discover_resources` and `execute_resource` without creating a separate MCP server or tool name for each business system.

#### Scenario: Add a resource without changing tools
- **WHEN** an administrator adds and binds a resource after a session has been created
- **THEN** the next discovery returns the resource while the Forge tool names remain unchanged

### Requirement: Runtime resource enforcement
The server MUST revalidate the binding, enabled state, environment, operation capability, and target boundary on every execution.

#### Scenario: Reject a production resource
- **WHEN** an Agent attempts to execute a resource marked PROD
- **THEN** the server rejects the operation without opening the database or application connection

#### Scenario: Restrict application calls to the configured origin
- **WHEN** an application call targets a different host or port from its configured base URL
- **THEN** the server rejects the call without sending credentials

### Requirement: Legacy compatibility without default injection
The system SHALL retain existing fixed ERP/SRM/SCM resource endpoints during migration but MUST NOT inject their fixed MCP servers into new ordinary development sessions by default.

#### Scenario: Start an ordinary development session
- **WHEN** Forge prepares the session MCP configuration
- **THEN** the session receives the Forge resource tools and does not receive fixed `erp_db`, `erp_app`, `srm_db`, `srm_app`, or `scm_db` servers

### Requirement: Connection test feedback stays with its datasource

The UI SHALL show progress and the final connection test result beside the relevant datasource row or editor action, rather than only below the full datasource list.

#### Scenario: Test from the editor

- **WHEN** an administrator tests an existing connection in its editor
- **THEN** progress and success with elapsed time or failure with a reason appear beside the action, and another test cannot be started while one is pending
- **AND** the request uses the saved datasource ID without saving form changes, as stated in the editor

#### Scenario: Retry or switch datasource

- **WHEN** the administrator retries a failed test or switches editors before a result arrives
- **THEN** retry clears the previous feedback, and results remain associated with their original datasource ID
- **AND** testing from a list row shows the result on that row without requiring scrolling to the list end

### Requirement: Fixed environment choices use the shared control

The datasource editor SHALL use the shared Combobox in selection-only mode for environment and middleware type, with theme-consistent option rendering and keyboard navigation.

#### Scenario: Select an environment with an existing value

- **WHEN** the administrator opens the environment selector while UAT or another standard value is selected
- **THEN** the full LOCAL, DEV, TEST, UAT and PROD list is shown with Chinese labels and a selected marker, rather than filtered by the current value
- **AND** selecting an option updates only the draft until the administrator saves through the existing datasource API

#### Scenario: Preserve a historical environment

- **WHEN** an existing datasource contains a custom environment outside the standard choices
- **THEN** its exact value remains visible as a historical value and is preserved on save unless the administrator explicitly selects a standard option
- **AND** the UI change does not alter connection addresses, resource authorization or server environment enforcement

#### Scenario: Existing editable consumers

- **WHEN** a caller uses Combobox without selection-only mode
- **THEN** existing free-text input behavior is preserved

### Requirement: Bound SQL connection acquisition failures

The SQL resource pool MUST serialize creation per datasource ID, close failed pools and stop the driver's automatic connection retries after an acquisition failure. A healthy full pool MUST time out without being replaced.

#### Scenario: Credentials rotate while a pool is in use

- **WHEN** a new physical connection fails with an authentication or account lock/expiry error
- **THEN** the pool closes and ordinary requests return an actionable paused-state error without further physical connection attempts
- **AND** changes to labels, notes or environment do not reset the paused state

#### Scenario: Recover through the existing configuration and test actions

- **WHEN** different connection fields are saved, or the administrator explicitly tests after the 30-second authentication cooldown
- **THEN** the next eligible request may probe the connection once, resuming reuse only on success
- **AND** repeated tests during cooldown do not connect, stale configuration cannot restore old credentials, and deleted resources cannot be revived by late requests or update notifications

#### Scenario: Transient failure and concurrent requests

- **WHEN** non-authentication connection failures continue under concurrent requests
- **THEN** request-driven probes use successive 30, 60, 120, 240 and at most 300-second cooldowns with one probe at a time per datasource
- **AND** no background retry scheduler is created, other resources remain independent, and initialization failures release their pool
### Requirement: 咨询 SQL 执行前评估

网页和 SDK 咨询 SHALL 在共享只读查询入口按绑定的数据源类型评估 SQL。MySQL 使用普通 EXPLAIN，Oracle 只读核对相同语句的缓存执行计划，禁止为预检查写入 Oracle 计划表。

#### Scenario: 查询计划显示大范围扫描

- **WHEN** 咨询查询的扫描估算超出预算，或者大范围 SQL 无法可靠评估
- **THEN** 查询不执行，返回风险原因。咨询可根据已有条件优化 SQL 并重新评估。

#### Scenario: 结果超过咨询预算

- **WHEN** 已放行查询的结果超过行数或字节预算
- **THEN** 返回预算内的完整行并显式标记截断。
