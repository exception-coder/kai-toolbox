# Vibe Coding 直连接口

同事可从脚本或应用调用 Claude、Codex，拿到完整文本后用会话 ID 继续提问。接入前请向 Forge 管理员取得后端地址。第一版能力名为 `text`，适合问答、总结和根据粘贴的代码给出建议。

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

`GET /capabilities` 返回 `{engine, capability}` 数组，反映已实现的组合。`POST /turns` 同步返回 `{sessionId, engine, capability, text}`。`message` 上限为 8000 字符。引擎在会话创建后固定。上下文使用最近四轮成功记录，每轮最多保留答复前 8000 字符。会话 ID 应仅在调用方内部保存。连续 30 分钟无成功轮次或后端重启后，会话失效。

| 状态 | 处理方式 |
|---|---|
| `400` | 检查消息及引擎、能力组合 |
| `403` | 检查直连地址或请管理员核对公网出口 IP |
| `404` | 会话不存在或已过期，省略 `sessionId` 重新开始 |
| `409` | 等当前轮次完成，或新建会话切换引擎 |
| `429` | 当前执行或会话容量已满，稍后提交 |
| `502` / `504` | 引擎失败或超时。如果连接先断开，调用方无法判断处理结果，避免自动重发 |

## 配置网络入口

RFC 1918 私网 IPv4 和 IPv6 ULA 直连默认放行。公网出口 IP 须逐个加入后端配置 `toolbox.vibe-connect.allowed-ips`，也可设置环境变量 `TOOLBOX_VIBE_CONNECT_ALLOWED_IPS`。值为逗号分隔的 IPv4 或 IPv6 字面量，公网名单默认留空。用 `toolbox.vibe-connect.enabled=false` 可关闭接口。

默认使用客户端连接地址。从 Forge 本机可通过局域网地址测试，回环代理连接会被拒绝。直连部署应使用 `server.forward-headers-strategy=NONE`。经反向代理部署时，代理必须移除来访者填写的转发头并重新写入真实来源，容器只信任具体代理地址。现有 Cloudflare Tunnel 通过回环地址回源，默认无法访问本接口。公网接入须先在受控代理上配置真实来源恢复和源站访问限制，再使用 HTTPS 验证白名单命中、未命中和伪造头三个场景。参见 [Spring Boot 代理配置](https://docs.spring.io/spring-boot/3.4/how-to/webserver.html#howto.webserver.use-behind-a-front-end-proxy)、[Cloudflare 来源头信任条件](https://developers.cloudflare.com/fundamentals/reference/http-headers/#trust-visitor-ip-headers)。
