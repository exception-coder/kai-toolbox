## Purpose
外部业务用户持续实施答疑。

## ADDED Requirements

### Requirement: 飞书数字员工通过 MCP 接续咨询

独立 MCP 适配服务 SHALL 复用 SDK 的异步提交与按请求 ID 查询。每个通道使用独立 Forge 应用凭据，租户绑定由服务端配置。服务 SHALL 通过 Forge 分配的固定 Bearer Token 认证通道。工具发现只需 Token。业务工具 SHALL 从可信调用方注入的 X-Consult-User-Id 读取稳定员工 ID，并按该员工生成咨询身份和请求键。

#### Scenario: 同一员工跨连接追问

- **WHEN** 同一个飞书智能体收到同一员工的两条咨询，分别通过独立 MCP 连接提交
- **THEN** 两条消息按不同消息标识提交给同一 Forge 咨询身份并接续原会话。重复提交同一标识与消息时复用原任务

#### Scenario: 员工查不到他人的任务

- **WHEN** 另一员工使用原消息标识查询
- **THEN** 服务在当前员工范围查询并不返回对方答复。Token 无效或业务请求缺少合法员工身份时拒绝执行

#### Scenario: 无需面向员工回复

- **WHEN** Forge 返回 UPDATE_ONLY 或 IGNORE
- **THEN** 适配层返回处理动作，回复正文为空

### Requirement: 调用方会话标识支持汉字

Forge SHALL 接受由汉字、ASCII 字母数字及 `_.:-` 组成且长度为 1–100 个 Unicode 码点的 `conversationId`。连续答疑可省略该字段，任务查询返回已保存的原值。续接身份和幂等机制使用现有规则。

#### Scenario: 使用可读会话标识保存和查询任务

- **WHEN** 调用方传入含汉字的合法会话标识
- **THEN** Forge 按原值保存及返回，旧格式请求仍可提交，相同请求号和内容返回原任务

#### Scenario: 非法字符或长度

- **WHEN** 会话标识为空字符串、超过 100 个 Unicode 码点或含非允许字符
- **THEN** Forge 拒绝请求，其他身份字段沿用原校验

### Requirement: 连续会话确认未发送后的恢复

当原生执行器确认本轮尚未发送且失败已收口时，Forge SHALL 只释放本轮任务占用，保留原线程及失败记录。状态未知时 SHALL 继续拒绝重放，并向同应用返回占用任务 ID。Forge 管理员可凭已核实的未发送或已停止结论、原线程及证据引用，释放仍由该失败任务持有的占用。

#### Scenario: 线程准备失败

- **WHEN** 原生线程恢复报错，执行器确认尚未发出轮次
- **THEN** Forge 记录准备失败并提示人工重试，后续请求可继续使用原线程

#### Scenario: 旧占用由管理员核对后释放

- **WHEN** 管理员提交证据引用、原线程和未发送或已停止的核对结论
- **THEN** Forge 核对应用、线程和占用任务一致后释放，保留原失败任务并记录操作者

### Requirement: Scoped persistent user conversation
服务 SHALL 将可选 externalUserId 与认证 clientId、授权 tenantId 共同绑定稳定 Codex 会话，不接受调用方提供原生 thread 身份。省略参数保持无状态分析。

#### Scenario: Resume and isolate
- **WHEN** 同一用户以新 requestId 提交后续消息
- **THEN** 续接同一原生线程；不同应用、租户或用户不得共享线程。

#### Scenario: Minimal continuous request
- **WHEN** 已认证应用只提供 tenantId、externalUserId、requestId 和 description
- **THEN** 接受连续答疑请求，固定 agentId 由服务端提供；problemId、conversationId、title 为可选调用方资料，不制造问题编号或把来源会话当原生线程。无外部用户身份时保持旧必填合同。

#### Scenario: Unknown execution
- **WHEN** 执行结果不确定或线程不可恢复
- **THEN** 返回明确失败或待核对状态，不自动重放或替换线程；重复请求保持原身份。

### Requirement: Stable instruction and explicit message disposition
服务 SHALL 将实施答疑规则作为每轮开发者指令，保留用户资料的不可信边界，并返回明确消息处理动作。

#### Scenario: Chatter and follow-up
- **WHEN** 收到无关闲聊或已知问题的简短追问
- **THEN** 前者 IGNORE 且无回复，后者关联上下文回答；空回复不能自动等同人工转交。

#### Scenario: Reuse shared consultation instructions
- **WHEN** 为外部用户创建或续接实施答疑会话
- **THEN** 每轮复用一份统一咨询表达规则，仅补 SDK 消息处理约定和当前模式的输出合同；连续模式不混入无状态候选数量，IM 原文不追加平台规则，续接不累积重复指令。

### Requirement: SDK provenance and aggregation evidence
SDK 响应 SHALL 提供用户和会话关联，实施答疑会话标题以 -实施答疑 结尾；文档说明接入方按消息及回复记录归并问题。

#### Scenario: Daily review
- **WHEN** 接入方执行日终归并
- **THEN** 以明确时区、消息记录和处理结果整理问题及回复，区分建议回复与实际外发，支持迟到结果补算。

### Requirement: 外部用户标识支持汉字

连续答疑提交 SHALL 接受由汉字、ASCII 英文字母和数字以及 _.:- 组成的 externalUserId，长度按 1–100 个 Unicode 码点计算，原样存储和返回。

#### Scenario: 中文标识续接与独立会话
- **WHEN** 应用使用同一合法中文标识连续提交并在需要时使用另一个合法中文标识
- **THEN** 连续提交复用当前会话，新标识使用独立会话，响应仍保留原中文标识。
