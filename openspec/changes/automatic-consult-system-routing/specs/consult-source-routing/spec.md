## ADDED Requirements

### Requirement: 无需预选系统即可咨询

系统 SHALL 始终自动识别问题或截图，首问不展示系统选择框或识别模式切换，提供有界候选供助手探索，不把启动目录视为问题归属。

#### Scenario: 使用统一咨询流程

- **WHEN** 用户新建咨询或携带上下文新建咨询
- **THEN** 使用服务端当前流程，不展示或提交旧调度版本选择，不继承来源会话的旧调度版本
- **AND** 历史列表不展示旧实现版本标签；已有会话记录和冻结流程仍保留

#### Scenario: 截图来自另一个前端项目

- **WHEN** 用户未指定系统并提交问题
- **THEN** 候选来自可见、可用、未排除的目录，最多八个，按管理员配置顺序排列，不读取使用历史排序
- **AND** 助手按用户提供的文字、图片、URL 及会话上下文选择相关系统，使用排序处理不明确的线索，无需逐项检查所有候选
- **AND** 只有仍无法区分时才请求URL等最少信息

#### Scenario: 用户选中的系统未命中

- **WHEN** 用户通过图谱标记发问系统后提交首问
- **THEN** 将它放首位，再保留其他系统的管理员相对顺序，最后截取候选上限
- **AND** 选择不等于已确认服务端，未命中继续核查下一候选，不退回单项目模式

#### Scenario: 登记名称不同或优先项失效

- **WHEN** 配置目录名与项目登记名不同，或首查优先项已失效
- **THEN** 按完整源码路径唯一关联显示配置；有效候选不因名称或大小写差异被移除
- **AND** 自动首问忽略失效优先项，按管理员有效顺序继续，清除失效优先项的模块标签，保留问题
- **AND** 不将失效目录加入权限范围，无有效候选或旧指定单项目模式仍明确拒绝，恢复会话同样按路径复查

#### Scenario: 标记系统时保留问题草稿

- **WHEN** 用户已编写问题后通过指针或键盘激活图谱系统
- **THEN** 保留问题和附件，只显示该系统将优先探索的轻提示
- **AND** 首问始终发送autoDetect=true，不出现系统下拉

#### Scenario: 桌面首问回车与失败恢复

- **WHEN** 用户在桌面首问输入框按普通Enter，或服务端创建请求失败
- **THEN** Enter沿用发送按钮的可发送判断，Shift+Enter换行，输入法组合输入的Enter不发送
- **AND** 失败时在原输入区显示原因与重试入口，问题和附件保留，处理中不重复发送

### Requirement: 管理员维护共用的探索顺序

系统 SHALL 在原咨询配置中复用sortOrder保存探索顺序，只有管理员可以写入。

#### Scenario: 管理员调整顺序并保存

- **WHEN** 管理员上移或下移项目并保存
- **THEN** 保留该项目别名与显示状态，按列表次序原子保存，后续新咨询采用此顺序
- **AND** 隐藏及不可用项目不进入候选；现有咨询保持原冻结顺序

#### Scenario: 保存失败或普通用户尝试修改

- **WHEN** 保存失败或非管理员调用保存接口
- **THEN** 失败界面保留编辑顺序供重试，非管理员写入被拒绝

#### Scenario: 图谱未就绪

- **WHEN** 图谱预热或排队
- **THEN** 不视为未命中、不缓存为完成证据、不反复等待
- **AND** 使用有界结构线索和明确子目录继续定位

### Requirement: 源码范围按调用隔离且可撤销

系统 SHALL 每次核验服务端候选和真实目标路径，返回来源项目，拒绝任意根和失效范围。

#### Scenario: 两项目有同名文件

- **WHEN** 并发读取两个候选的同名文件
- **THEN** 各自使用正确根及缓存，不串用证据

#### Scenario: 越界、撤销或核验失败

- **WHEN** 请求未知候选、逃逸路径、已撤销目录或核验服务失败
- **THEN** 拒绝读取，不回退锚点或开放终端绕过

### Requirement: 用户纠正优先且不扩大数据权限

系统 SHALL 在原咨询保存服务端焦点，区分模型定位与用户指定，保留既有资源授权。

#### Scenario: 用户纠正结果

- **WHEN** 用户在原咨询指定候选
- **THEN** 保留对话、附件和草稿，保存USER焦点，拒绝模型覆盖、并发旧写及归档后写
- **AND** 失败可原地重试，不创建新会话

#### Scenario: 无需先保存焦点即可使用候选的资源绑定

- **WHEN** 自动咨询需要查阅数据或站点，候选中的目标系统已有资源中心的只读绑定
- **THEN** 助手按候选与资源元信息自行选择 bindingId，服务端核对当前候选和该绑定，直接访问数据库或站点，无需在流程节点重选绑定或先保存源码焦点
- **AND** 用户已经纠正时仅可用该系统的绑定，越界、停用、不支持的环境或能力仍拒绝

#### Scenario: 自动咨询追问

- **WHEN** 用户在已有候选范围的咨询中发送新一轮
- **THEN** 同一 Agent 结合上下文回答，正常入口无需先派发提示词或额外请求分类，显式新建入口仍可用

#### Scenario: 恢复旧咨询

- **WHEN** 快照仍是旧数组且没有候选范围
- **THEN** 保持原单目录，不自动加入其他项目
### Requirement: SDK 咨询查询 ERP 生产日志

For an active SDK analysis with the configured ERP project in scope, the consultation MCP SHALL allow read-only lookup of a dated ERP log using a literal keyword. It SHALL return bounded neighboring lines across log levels and identify the scanned part of the file. Without the project grant or configured verified SFTP resource it SHALL reject access.

#### Scenario: 查找生产单据的日志上下文

- **WHEN** a scoped SDK consultation queries the date and order or request identifier
- **THEN** the server searches the configured ERP daily log and returns bounded matching snippets together with a server evidence identifier
