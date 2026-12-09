## 入口与执行边界

`GET /api/vibe-connect/v1/capabilities` 返回声明支持的引擎与能力，`POST /api/vibe-connect/v1/turns` 接收 `sessionId`、`engine`、`capability` 和 `message`，同步返回完整文本。首版只有 `text`，引擎为 `claude` 和 `codex`。Java 维护短期、进程内的对话上下文，复用现有 `AgentOneShotRunner`、Sidecar 和更新期间的接单门槛。首次成功后返回随机会话 ID，固定引擎与能力。单会话一次一轮，失败不写入上下文，服务不自动重放请求。

Codex 复用现有纯文本配置和原生 App Server，使用临时空目录、只读沙箱和禁止 MCP 的配置。Claude 复用禁用工具和设置源的 SDK 路径，同样使用临时空目录。工作台会话、工具、工作目录以及账号参数均不通过接口开放。现有开发会话的授权合同继续生效。参见 [OWASP Agent 工具最小权限](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html#1-tool-security-least-privilege)。

## 客户端 IP

默认使用 Servlet 客户端地址，开放 RFC 1918 IPv4 和 IPv6 ULA。公网只允许配置中的精确 IP。默认拒绝回环地址，本仓 Cloudflare 公网隧道通过回环地址回源，因此默认无法访问新接口。经过反向代理时，部署方须在可信入口核验真实来源并覆盖转发头，限定可信代理地址后再由容器恢复客户端 IP。上线前须在真实路径分别验证公网允许、拒绝和伪造头拒绝。参见 [Spring Boot 3.4 代理配置](https://docs.spring.io/spring-boot/3.4/how-to/webserver.html#howto.webserver.use-behind-a-front-end-proxy)、[RFC 1918](https://www.rfc-editor.org/rfc/rfc1918.html#section-3)、[Cloudflare 来源头的信任条件](https://developers.cloudflare.com/fundamentals/reference/http-headers/#trust-visitor-ip-headers)。

## 产品原则

适用 OBJ-01、NAV-01、AI-01、FEED-01、IDEM-01。以 API 会话 ID 续接，入口为 HTTP，不增加页面、焦点或移动端路径。成功返回答复和会话 ID，过期可新开，冲突待当轮完成后处理。网络断开时调用方无法确认结果，首版无请求幂等键，客户端不得自动重试提交。同会话并发直接拒绝。
