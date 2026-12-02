# 让飞书数字员工使用 Forge 业务咨询

适配服务使用 Streamable HTTP，在同一个飞书数字员工里按员工接续 Forge 会话。一个部署实例对应一个通道及一个租户。新增独立通道时，为该通道单独签发 Forge 应用凭据。

```mermaid
flowchart LR
  A["飞书数字员工"] -->|"员工签名 + 当前问题"| B["Forge 咨询 MCP"]
  B -->|"现有 SDK 提交与查询"| C["Forge 业务咨询"]
  C --> D["同一员工的咨询会话"]
```

## 配置与启动

1. 在 Aily 的测试智能体里添加自定义 MCP，使用 Streamable HTTP，开启 JWT 身份令牌，将配发的签名密钥放入服务端密钥管理。地址使用飞书可访问的 HTTPS 入口 `/mcp`，由反向代理转发至适配服务。群聊需要用户身份时，按飞书文档配置群聊工具授权。
2. 为该通道设置服务端环境变量，再从仓库执行下方命令。部署以同一源码版本构建 SDK 与适配服务。

| 变量 | 用途 |
| --- | --- |
| `FORGE_BASE_URL` | SDK 访问的 Forge 根地址 |
| `FORGE_CLIENT_ID`、`FORGE_CLIENT_SECRET` | 本 MCP 通道独立使用的应用凭据 |
| `FORGE_TENANT_ID` | 上述 Forge 应用绑定的租户 |
| `AILY_TENANT_ID`、`AILY_AGENT_ID` | 允许接入的飞书租户及智能体 |
| `AILY_JWT_SECRET` | Aily 配发的身份验签密钥 |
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

反向代理保留 `x-aily-jwt`、`Origin` 和 MCP 协议头。配置代理的请求速率与请求体上限，日志避免记录身份头和咨询正文。服务默认仅监听回环地址。

## 数字员工如何调用

- `consult_submit(requestId, description)` 提交一条员工原始消息。能拿到飞书消息 ID 时直接用它。自定义 MCP 只有身份头时，由调用方创建并保存唯一请求 ID。这一 ID 在该消息的查询和重试中保持一致。
- `consult_get(requestId)` 查询同一员工发起的任务。任务仍在排队或执行时，交给工作流延后查询，避免密集轮询。只有 `messageAction=REPLY` 且有回复正文时才回复员工。提交或查询失败时保留原请求标识。

## 飞书实测

同一员工发送「样衣怎么扫码？」，记录工具返回的 `sessionId`。从另一段对话再发「手机端怎么操作？」，核对返回相同的 `sessionId`，以及答复能延续样衣扫码语境。用另一员工提问并核对会话不同，再检查群聊是否能取得签名身份。当前仓库的自动化用真实 MCP 客户端、HTTP 和 SDK，模拟飞书身份及 Forge 后端响应。

[飞书自定义 MCP 与身份验签说明](https://aily.feishu.cn/hc/1u7kleqg_73ahi33a) · [现有连续答疑合同](../EXTERNAL-USER-REFERENCE.md)
