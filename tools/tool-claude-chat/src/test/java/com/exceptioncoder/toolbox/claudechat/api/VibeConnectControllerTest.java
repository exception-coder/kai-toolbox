package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.service.VibeConnectService;
import com.exceptioncoder.toolbox.claudechat.service.attachments.VibeConnectAttachments.Upload;
import com.exceptioncoder.toolbox.common.exception.GlobalExceptionHandler;
import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner;
import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ExecutionRequest;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class VibeConnectControllerTest {
    private static final String BASE = "/api/vibe-connect/v1";
    private final ObjectMapper json = new ObjectMapper();
    private final AgentOneShotRunner runner = mock(AgentOneShotRunner.class);
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        when(runner.supportedEngines()).thenReturn(Set.of("claude", "codex", "opencode"));
        mvc = MockMvcBuilders.standaloneSetup(new VibeConnectController(new VibeConnectService(runner, json), json,
                        "203.0.113.7,2001:db8::7"))
                .setControllerAdvice(new GlobalExceptionHandler())
                .build();
    }

    @Test
    void admitsDirectPrivateAndAllowlistedClientsOnly() throws Exception {
        for (String ip : Set.of("10.0.0.7", "172.31.1.1", "192.168.0.4", "fd01::7", "203.0.113.7", "2001:db8:0::7")) {
            mvc.perform(from(get(BASE + "/capabilities"), ip))
                    .andExpect(status().isOk())
                    .andExpect(header().string("Cache-Control", "no-store"))
                    .andExpect(jsonPath("$.length()").value(10))
                    .andExpect(jsonPath("$[?(@.engine == 'antigravity')].connectEnabled").value(false))
                    .andExpect(jsonPath("$[?(@.engine == 'codex')].inputTypes[2]").value("image"));
        }
        for (String ip : Set.of("127.0.0.1", "::1", "203.0.113.8", "172.32.0.1", "169.254.0.4")) {
            mvc.perform(from(get(BASE + "/capabilities"), ip)
                            .header("X-Forwarded-For", "10.0.0.5").header("CF-Connecting-IP", "203.0.113.7"))
                    .andExpect(status().isForbidden());
        }
        mvc.perform(from(post(BASE + "/turns").contentType(MediaType.APPLICATION_JSON).content("not-json"), "203.0.113.8"))
                .andExpect(status().isForbidden());
    }

    @Test
    void continuesOnlyItsOwnSessionUnderTheTextPolicy() throws Exception {
        when(runner.runOnce(any(ExecutionRequest.class))).thenAnswer(invocation -> {
            ExecutionRequest request = invocation.getArgument(0);
            assertThat(request.toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_CONNECT_TEXT);
            assertThat(request.codexHome()).isNull();
            assertThat(request.apiBaseUrl()).isNull();
            try (var entries = Files.list(Path.of(request.cwd()))) {
                assertThat(entries).isEmpty();
            }
            var input = json.readTree(request.userPrompt());
            if (input.path("message").asText().equals("继续")) {
                assertThat(input.path("history").get(0).path("user").asText()).isEqualTo("第一轮");
                assertThat(input.path("history").get(0).path("assistant").asText()).isEqualTo("固定结果");
            }
            return "固定结果";
        });
        String id = startSession();
        mvc.perform(turn(id, "codex", "text", "继续"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.sessionId").value(id));
        mvc.perform(turn(id, "claude", "text", "换引擎"))
                .andExpect(status().isConflict());
        mvc.perform(turn("29e30147-41a5-404d-9898-549952c7a1a5", "codex", "text", "工作台 ID"))
                .andExpect(status().isNotFound());
        mvc.perform(turn(null, "codex", "shell", "未知能力")).andExpect(status().isBadRequest());
        mvc.perform(turn(null, "unknown", "text", "未知引擎")).andExpect(status().isBadRequest());
        mvc.perform(turn(null, "antigravity", "text", "未开放引擎")).andExpect(status().isServiceUnavailable());
        verify(runner, times(2)).runOnce(any(ExecutionRequest.class));
    }

    @Test
    void submitsFileContentAndImageToTheSelectedEngine() throws Exception {
        byte[] image = Base64.getDecoder().decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aMh8AAAAASUVORK5CYII=");
        Upload file = new Upload("提纲.md", "附件实际文字".getBytes(StandardCharsets.UTF_8));
        Upload picture = new Upload("像素.png", image);
        when(runner.runObserved(any(ExecutionRequest.class), any())).thenAnswer(invocation -> {
            ExecutionRequest request = invocation.getArgument(0);
            assertThat(request.engine()).isEqualTo("copilot");
            assertThat(json.readTree(request.userPrompt()).path("documents").get(0).path("text").asText())
                    .isEqualTo("附件实际文字");
            List<AgentOneShotRunner.ImageInput> images = invocation.getArgument(1);
            assertThat(images).containsExactly(new AgentOneShotRunner.ImageInput(Base64.getEncoder().encodeToString(image), "image/png"));
            return new AgentOneShotRunner.ObservedResult("结果", null, null, null, null);
        });
        mvc.perform(turn(new VibeConnectController.TurnRequest(null, "copilot", "text", "阅读附件", List.of(file, picture))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.engine").value("copilot"));
        mvc.perform(turn(new VibeConnectController.TurnRequest(null, "qwen", "text", "读取图片", List.of(picture))))
                .andExpect(status().isUnsupportedMediaType());
        mvc.perform(turn(new VibeConnectController.TurnRequest(null, "claude", "text", "读取假图片",
                List.of(new Upload("fake.png", file.data()))))).andExpect(status().isUnsupportedMediaType());
        mvc.perform(turn(new VibeConnectController.TurnRequest(null, "claude", "text", "超限",
                List.of(new Upload("large.txt", new byte[3 * 1024 * 1024 + 1])))))
                .andExpect(status().isPayloadTooLarge());
        verify(runner, times(1)).runObserved(any(ExecutionRequest.class), any());
    }

    @Test
    void rejectsConcurrentTurnsAndKeepsFailedInputOutOfHistory() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        when(runner.runOnce(any(ExecutionRequest.class))).thenReturn("固定结果").thenAnswer(invocation -> {
            entered.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            throw new IllegalStateException("native error");
        }).thenAnswer(invocation -> {
            ExecutionRequest request = invocation.getArgument(0);
            assertThat(json.readTree(request.userPrompt()).path("history").size()).isEqualTo(1);
            return "恢复";
        });
        String id = startSession();
        var failing = CompletableFuture.supplyAsync(() -> {
            try {
                return mvc.perform(turn(id, "codex", "text", "会失败")).andReturn().getResponse().getStatus();
            } catch (Exception e) {
                throw new IllegalStateException(e);
            }
        });
        try {
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            mvc.perform(turn(id, "codex", "text", "并发轮次")).andExpect(status().isConflict());
        } finally {
            release.countDown();
        }
        assertThat(failing.get(5, TimeUnit.SECONDS)).isEqualTo(502);
        mvc.perform(turn(id, "codex", "text", "再问")).andExpect(status().isOk());
    }

    private String startSession() throws Exception {
        var response = mvc.perform(turn(null, "codex", "text", "第一轮"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.text").value("固定结果"))
                .andReturn().getResponse();
        return json.readTree(response.getContentAsByteArray()).path("sessionId").asText();
    }

    private MockHttpServletRequestBuilder turn(String id, String engine, String capability, String message) throws Exception {
        return turn(new VibeConnectController.TurnRequest(id, engine, capability, message, null));
    }

    private MockHttpServletRequestBuilder turn(VibeConnectController.TurnRequest data) throws Exception {
        return from(post(BASE + "/turns").contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(data)), "10.0.0.7");
    }

    private static MockHttpServletRequestBuilder from(MockHttpServletRequestBuilder request, String ip) {
        return request.with(mockRequest -> {
            mockRequest.setRemoteAddr(ip);
            return mockRequest;
        });
    }
}
