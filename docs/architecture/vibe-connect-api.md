# Vibe Coding 直连接口

同事可从脚本或应用选择 Vibe Coding 引擎，附加文件或图片，拿到完整文本后用会话 ID 继续提问。接入前请向 Forge 管理员取得后端地址。能力名 `text` 表示返回文本。

## 第一次调用

以下命令适用于 PowerShell。将示例地址替换为实际后端地址。

```powershell
$base = 'http://forge-internal.example:18080/api/vibe-connect/v1'
Invoke-RestMethod "$base/capabilities"

$request = @{ engine = 'codex'; capability = 'text'; message = '用两句话说明这段设计的作用：……' }
$answer = Invoke-RestMethod "$base/turns" -Method Post -ContentType 'application/json; charset=utf-8' `
  -Body ($request | ConvertTo-Json -Compress)
$answer.text

$request.sessionId = $answer.sessionId
$request.message = '再给一个使用例子。'
Invoke-RestMethod "$base/turns" -Method Post -ContentType 'application/json; charset=utf-8' `
  -Body ($request | ConvertTo-Json -Compress)
```

`GET /capabilities` 返回 `engine`、`capability`、`connectEnabled`、`inputTypes` 和可选的 `reason`，不探测账号登录状态。`POST /turns` 同步返回 `{sessionId, engine, capability, text}`。`message` 上限为 8000 字符。引擎在会话创建后固定。上下文使用最近四轮成功记录，包括文本文件内容和每轮答复前 8000 字符。图片只随上传当轮发送，追问需要原图时请重新附上。调用方应妥善保存会话 ID。连续 30 分钟无成功轮次或后端重启后，会话失效。

## 发送附件

给同一个 JSON 请求加 `attachments`。每项为 `{name, data}`，`data` 是文件字节的 Base64 字符串。

```powershell
$request.attachments = @(@{
  name = '记录.md'
  data = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path './记录.md').Path))
})
Invoke-RestMethod "$base/turns" -Method Post -ContentType 'application/json; charset=utf-8' `
  -Body ($request | ConvertTo-Json -Depth 5 -Compress)
```

每轮最多 4 个附件，原始字节合计最多 3 MiB，提取的文件文本合计最多 16000 字符。文件支持 UTF-8 的 TXT、Markdown、CSV、JSON、YAML、日志及常用源码格式。图片支持 PNG 和 JPEG。Word、Excel、PDF 目前需要先转成支持的文本格式。附件解析只读取请求内容。

| 引擎 | 可用输入 |
|---|---|
| Claude、Codex、Pi、Copilot、DeepSeek Harness、Hermes、OpenCode | 文本、文件、图片。图片要求当前原生模型或运行时支持视觉 |
| Qwen、ZCode | 文本、文件 |
| Antigravity | 能力清单列出，暂未开放直连 |

| 状态 | 处理方式 |
|---|---|
| `400` | 检查消息及引擎、能力组合 |
| `403` | 检查直连地址或请管理员核对公网出口 IP |
| `404` | 会话不存在或已过期，省略 `sessionId` 重新开始 |
| `409` | 等当前轮次完成，或新建会话切换引擎 |
| `413` / `415` | 减少附件大小或数量，或改用当前引擎支持的输入格式 |
| `429` | 当前执行或会话容量已满，稍后提交 |
| `502` / `504` | 引擎失败或超时。如果连接先断开，调用方无法判断处理结果，避免自动重发 |
| `503` | 当前引擎未开放直连 |

## 配置网络入口

RFC 1918 私网 IPv4 和 IPv6 ULA 直连默认放行。公网出口 IP 须逐个加入后端配置 `toolbox.vibe-connect.allowed-ips`，也可设置环境变量 `TOOLBOX_VIBE_CONNECT_ALLOWED_IPS`。值为逗号分隔的 IPv4 或 IPv6 字面量，公网名单默认留空。用 `toolbox.vibe-connect.enabled=false` 可关闭接口。

默认使用客户端连接地址。从 Forge 本机可通过局域网地址测试，回环代理连接会被拒绝。直连部署应使用 `server.forward-headers-strategy=NONE`。经反向代理部署时，代理必须移除来访者填写的转发头并重新写入真实来源，容器只信任具体代理地址。现有 Cloudflare Tunnel 通过回环地址回源，默认无法访问本接口。公网接入须先在受控代理上配置真实来源恢复和源站访问限制，再使用 HTTPS 验证白名单命中、未命中和伪造头三个场景。参见 [Spring Boot 代理配置](https://docs.spring.io/spring-boot/3.4/how-to/webserver.html#howto.webserver.use-behind-a-front-end-proxy)、[Cloudflare 来源头信任条件](https://developers.cloudflare.com/fundamentals/reference/http-headers/#trust-visitor-ip-headers)。
