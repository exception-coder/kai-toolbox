package com.exceptioncoder.toolbox.claudechat.config;

import lombok.Data;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

import java.util.List;

/** claude-chat 工具配置。sidecar 启动与连接参数。 */
@Data
@Component
@ConfigurationProperties(prefix = "toolbox.claude-chat")
public class ClaudeChatProperties {

    /** 是否启用本工具 */
    private boolean enabled = true;

    /** Node sidecar 工程目录（相对 jar 运行目录或绝对路径），内含已构建的 dist/server.js */
    private String sidecarDir = "sidecar/claude-agent";

    /** 启动 sidecar 的命令；默认 node dist/server.js */
    private String nodeCommand = "node";

    /** sidecar 入口脚本（相对 sidecarDir） */
    private String entryScript = "dist/server.js";

    /** sidecar 监听端口，仅绑 127.0.0.1。Java 作为 WS 客户端连接此端口 */
    private int sidecarPort = 18890;

    /** 运行入口发现无法安全回收的端口冲突时，阻止 AI 运行时启动；不影响宿主服务。 */
    private String sidecarStartupError;

    /** 浏览器无操作时，权限/提问请求多久未决策即按 deny（毫秒） */
    private long decisionTimeoutMs = 5 * 60 * 1000L;

    /** 每会话事件环形缓冲容量（用于断连重连回放当前一轮）。
     *  注意 assistantDelta 按流式分片逐条入缓冲，一轮长回复 + 工具调用很容易上千条，
     *  容量过小会在断连较久时把旧事件淘汰出窗导致回放空洞，故给足。 */
    private int eventBufferSize = 2000;

    /** 普通开发轮次是否要求模型报告任务收尾状态。 */
    private boolean taskCompletionReceiptEnabled = false;

    /** 等待 sidecar 就绪的最长时间（毫秒） */
    private long sidecarStartupTimeoutMs = 15_000L;

    /** 单个附件最大字节数，默认 50MB。 */
    private long maxAttachmentBytes = 50L * 1024 * 1024;

    /** 单条消息最多附件数。 */
    private int maxAttachmentsPerMessage = 10;

    /**
     * 一次性 Agent 任务（简历优化、PRD 需求分诊/工时评估/进度评估/开发文档生成等）最长等待
     * 时间（毫秒）。这里只是 application.yml 缺失该配置时的兜底默认值，实际生效值以
     * {@code toolbox.claude-chat.agent-one-shot-timeout-ms} 为准（当前配的是 20 分钟，
     * 开发文档生成偶尔会跑到 5 分钟以上）。
     */
    private long agentOneShotTimeoutMs = 1_200_000L;

    /** DeepSeek Harness Developer Preview；原生凭据与 Sidecar/Runtime 握手通过后才对前端开放。 */
    private DeepSeekHarness deepseekHarness = new DeepSeekHarness();

    @Data
    public static class DeepSeekHarness {
        private boolean enabled = true;
        /** 可选同版本 dsh CLI JavaScript 模块路径；为空使用官方 SDK 自带运行时。 */
        private String command = "";
        /** 保留旧配置的显式错误提示；新版 SDK 不接受旧的 Runtime argv。 */
        private List<String> args = List.of();
        private String provider = "deepseek-official";
        private String model = "deepseek-flash";
        private Integer maxTokens;
        private long handshakeTimeoutMs = 90_000L;
        private long turnTimeoutMs = 30 * 60_000L;
    }
}
