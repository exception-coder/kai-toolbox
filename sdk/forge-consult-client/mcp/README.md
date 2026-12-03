# 让飞书数字员工使用 Forge 业务咨询

适配服务使用 Streamable HTTP，在同一个飞书数字员工里按员工接续 Forge 会话。一个部署实例对应一个通道及一个租户。新增独立通道时，为该通道单独签发 Forge 应用凭据。

```mermaid
flowchart LR
  A["飞书数字员工"] -->|"通道 Token + 员工 ID + 当前问题"| B["Forge 咨询 MCP"]
  B -->|"现有 SDK 提交与查询"| C["Forge 业务咨询"]
  C --> D["同一员工的咨询会话"]
```

## 配置与启动

1. 在 Aily 测试智能体里添加自定义 MCP，选择 Streamable HTTP。请求地址填写飞书可访问的 HTTPS /mcp 入口，固定请求头填 Authorization: Bearer <Forge 分配的通道 Token>。
2. 为该通道设置服务端环境变量，再从仓库执行下方命令。部署以同一源码版本构建 SDK 与适配服务。

| 变量 | 用途 |
| --- | --- |
| `FORGE_BASE_URL` | SDK 访问的 Forge 根地址 |
| `FORGE_CLIENT_ID`、`FORGE_CLIENT_SECRET` | 本 MCP 通道独立使用的应用凭据 |
| `FORGE_TENANT_ID` | 上述 Forge 应用绑定的租户 |
| `FORGE_CONSULT_MCP_TOKEN` | Forge 部署方生成的高熵固定 Bearer Token，建议使用 32 随机字节编码为 64 位十六进制 |
| `FORGE_CONSULT_MCP_PORT` | 本地监听端口，默认 18121 |
| `FORGE_CONSULT_MCP_ORIGIN` | 浏览器客户端确实发送 Origin 时配置允许的精确来源 |

```sh
cd sdk/forge-consult-client
npm ci
npm run build
cd mcp
npm ci
npm start
```

反向代理保留 Authorization、Origin 和 MCP 协议头，避免记录凭据与咨询正文。服务仅监听回环地址。

## 数字员工如何调用

固定 Bearer Token 可完成连接和工具发现。两个业务工具还需要调用方在请求头传入 `X-Consult-User-Id`。可信工作流或连接层从已登录的消息发送者提取稳定 ID，例如飞书 open_id。该头由持有通道 Token 的服务端注入，业务工具参数中没有员工 ID。固定 Token 只认证通道，因此接入方必须覆盖用户自行提供的同名头，不允许模型或员工任意指定身份。Aily 页面若只能配置静态 Header，可用固定 Token 发现工具，多员工续问需要接入能够动态注入发送者身份的工作流或网关。

- `consult_submit(requestId, description)` 提交一条员工原始消息。能拿到飞书消息 ID 时直接用它。拿不到原消息 ID 时，由调用方创建并保存唯一请求 ID。这一 ID 在该消息的查询和重试中保持一致。
- `consult_get(requestId)` 查询同一员工发起的任务。任务仍在排队或执行时，交给工作流延后查询，避免密集轮询。只有 `messageAction=REPLY` 且有回复正文时才回复员工。提交或查询失败时保留原请求标识。

## 飞书实测

同一员工发送「样衣怎么扫码？」，记录工具返回的 `sessionId`。从另一段对话再发「手机端怎么操作？」，核对返回相同的 `sessionId`，以及答复能延续样衣扫码语境。用另一员工提问并核对会话不同，再检查群聊能否取得稳定的员工身份。当前仓库的自动化用真实 MCP 客户端、HTTP 和 SDK，模拟可信接入方及 Forge 后端响应。

[飞书自定义 MCP 说明](https://aily.feishu.cn/hc/1u7kleqg_73ahi33a) · [现有连续答疑合同](../EXTERNAL-USER-REFERENCE.md)
