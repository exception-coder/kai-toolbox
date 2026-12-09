## 入口与执行边界

`GET /api/vibe-connect/v1/capabilities` 返回声明支持的引擎、输入类型与接入限制。`POST /api/vibe-connect/v1/turns` 额外接受可选 `attachments`，同步返回 `text`。Java 校验请求体、数量及总量，将 UTF-8 文件解析为内容数据，图片以原生图片块交给所选引擎。首次成功后返回随机会话 ID，固定引擎与能力。会话仅在内存保存最近四轮文本、截取后的答复和文件提取文本。图片只用于上传当轮。单会话一次一轮，失败不写入上下文，服务不自动重放请求。[OWASP 文件上传约束](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)

复用 `AgentOneShotRunner`、Sidecar 和接单门槛。Codex 使用原生 App Server 和只读沙箱，Claude 禁用工具及设置源，其余复用既有无工具适配。图片仅向支持原生图片输入的引擎发送，实际可用性取决于本机运行时和所选模型。Antigravity 的工作台适配缺少经过验证的无工具运行模式，在能力清单标为未开放。专用 Sidecar 消息类型防止旧版运行时误走普通执行。工作台会话、工具、工作目录及账号参数均不通过接口开放。[OWASP Agent 工具最小权限](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html#1-tool-security-least-privilege)、[Antigravity CLI 权限](https://antigravity.google/docs/cli-permissions/)

当前固定版本的 Qwen SDK 流式消息入口提取文本后发给引擎。ZCode 受限评审适配的原生请求使用字符串正文。两者在直连入口拒绝图片，避免成功返回但遗漏附件。

## 客户端 IP

默认使用 Servlet 客户端地址，开放 RFC 1918 IPv4 和 IPv6 ULA。公网只允许配置中的精确 IP。默认拒绝回环地址，本仓 Cloudflare 公网隧道通过回环地址回源，因此默认无法访问新接口。经过反向代理时，部署方须在可信入口核验真实来源并覆盖转发头，限定可信代理地址后再由容器恢复客户端 IP。上线前须在真实路径分别验证公网允许、拒绝和伪造头拒绝。参见 [Spring Boot 3.4 代理配置](https://docs.spring.io/spring-boot/3.4/how-to/webserver.html#howto.webserver.use-behind-a-front-end-proxy)、[RFC 1918](https://www.rfc-editor.org/rfc/rfc1918.html#section-3)、[Cloudflare 来源头的信任条件](https://developers.cloudflare.com/fundamentals/reference/http-headers/#trust-visitor-ip-headers)。

## 产品原则

适用 OBJ-01、NAV-01、AI-01、FEED-01、IDEM-01。以 API 会话 ID 续接，入口为 HTTP，不增加页面、焦点或移动端路径。成功返回答复和会话 ID，过期可新开，冲突待当轮完成后处理。网络断开时调用方无法确认结果，首版无请求幂等键，客户端不得自动重试提交。同会话并发直接拒绝。
