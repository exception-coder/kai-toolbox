## ADDED Requirements

### Requirement: Ordinary consultation publishes business answers

普通咨询 SHALL 提供业务结论、使用条件和可执行步骤。模型可以使用已授权的源码与只读查询。服务端 SHALL 在正文、历史、建议及文档发布时控制技术内容，原始工具结果留在查证链路。

#### Scenario: ERP credit question followed by a technical request

- **WHEN** 用户咨询 ERP 子客户如何共享父客户授信和账期，随后索要表结构和代码
- **THEN** 普通咨询给出业务入口和账期规则，过滤识别出的数据库或代码细节，并保留续问能力

#### Scenario: Read a published reply aloud

- **WHEN** 用户在支持语音合成的浏览器朗读一条已完成的回复
- **THEN** 朗读使用已显示的正文，用户能停止播放，切换咨询时结束朗读

### Requirement: ITCS is identified by authenticated application

Forge SHALL 通过已认证的 ITCS 应用身份保留现有分析服务合同。

#### Scenario: Existing ITCS credential

- **WHEN** ITCS 使用现有凭据提交最小普通请求并查询原任务
- **THEN** 原请求格式、结果字段及续接标识继续可用
