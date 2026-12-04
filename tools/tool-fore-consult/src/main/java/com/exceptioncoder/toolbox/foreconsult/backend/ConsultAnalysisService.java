package com.exceptioncoder.toolbox.foreconsult.backend;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PreDestroy;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

/** Durable task admission and a bounded adapter to the existing runner; never replays unknown executions. */
@Service
public class ConsultAnalysisService {
    private static final org.slf4j.Logger LOG = org.slf4j.LoggerFactory.getLogger(ConsultAnalysisService.class);
    private final ConsultBackendStore store;
    private final ConsultBackendAuth auth;
    private final ConsultAnalysisEvidence evidence;
    private final ConsultAnalysisModel model;
    private final ConsultAnalysisImages images;
    private final ConsultExternalImageSource externalImages;
    private final ObjectMapper mapper;
    private final long timeoutMs;
    private final ConsultAnalysisTelemetry telemetry;
    private final Semaphore slots = new Semaphore(2);
    private final ConcurrentHashMap<String, Thread> running = new ConcurrentHashMap<>();
    private volatile boolean ready;

    @org.springframework.beans.factory.annotation.Autowired
    public ConsultAnalysisService(ConsultBackendStore store, ConsultBackendAuth auth, ConsultAnalysisEvidence evidence,
            ConsultAnalysisModel model, ConsultAnalysisImages images, ObjectMapper mapper,
            ConsultExternalImageSource externalImages,
            @Value("${toolbox.fore-consult.backend.timeout-ms:180000}") long timeoutMs,
            ConsultAnalysisTelemetry telemetry) {
        this.store = store; this.auth = auth; this.evidence = evidence; this.model = model; this.images = images;
        this.externalImages = externalImages;
        this.mapper = mapper.copy().enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        this.mapper.disable(com.fasterxml.jackson.databind.MapperFeature.ALLOW_COERCION_OF_SCALARS);
        this.mapper.enable(com.fasterxml.jackson.core.JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
        if (timeoutMs < 1000 || timeoutMs > 600000) throw new IllegalArgumentException("分析任务超时须为 1000–600000ms");
        this.timeoutMs = timeoutMs;
        this.telemetry = telemetry;
    }

    public ConsultAnalysisService(ConsultBackendStore store, ConsultBackendAuth auth, ConsultAnalysisEvidence evidence,
            ConsultAnalysisModel model, ConsultAnalysisImages images, ObjectMapper mapper,
            ConsultExternalImageSource externalImages, long timeoutMs) {
        this(store, auth, evidence, model, images, mapper, externalImages, timeoutMs,
                new ConsultAnalysisTelemetry(com.exceptioncoder.toolbox.llm.observability.AgentTelemetry.noop(512)));
    }

    ConsultAnalysisService(ConsultBackendStore store, ConsultBackendAuth auth, ConsultAnalysisEvidence evidence,
            ConsultAnalysisModel model, ConsultAnalysisImages images, ObjectMapper mapper, long timeoutMs) {
        this(store, auth, evidence, model, images, mapper, new ConsultExternalImageSource("", "", ""), timeoutMs);
    }

    public record TaskView(String taskId, String requestId, String problemId, String conversationId, String status,
                           JsonNode result, Map<String, Object> error, long createdAt, Long startedAt,
                           Long finishedAt, Long policyVersion,
                           @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_EMPTY) List<String> attachmentIds,
                           @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL) String externalUserId) {}

    public record DirectResult(String requestId, JsonNode result) {}

    public DirectResult analyzeOnce(ConsultBackendStore.Client client, String raw) {
        var input = parse(raw).withDefaultMode();
        authorize(client, input);
        if (!input.attachmentIds().isEmpty()) {
            throw ConsultBackendException.invalid("即时分析请使用 imageRefs，不接受已上传附件");
        }
        if (input.externalUserId() != null) {
            return awaitPersistentAnalysis(client, raw);
        }
        if (!input.imageRefs().isEmpty()) { externalImages.requireAccess(client); }
        if (!slots.tryAcquire()) {
            throw new ConsultBackendException(429, "TASK_LIMITED", "分析繁忙，请稍后重试", true);
        }
        String executionId = UUID.randomUUID().toString();
        var work = new java.util.concurrent.FutureTask<DirectResult>(() -> {
            try (var execution = telemetry.start(client.id(), executionId, input, 0)) {
                execution.attribute("consult.mode", "DIRECT");
                try {
                    var activeClient = auth.active(client.id());
                    authorize(activeClient, input);
                    List<ConsultAnalysisEvidence.Packet> packets;
                    try (var stage = execution.stage("evidence")) {
                        packets = evidence.collect(input);
                        stage.success();
                    }
                    ConsultAnalysisImages.Inputs imageInputs;
                    try (var stage = execution.stage("images")) {
                        imageInputs = images.resolveExternal(client, input.imageRefs(), externalImages);
                        stage.success();
                    }
                    if (Thread.currentThread().isInterrupted()) {
                        throw new InterruptedException();
                    }
                    var result = (ObjectNode) mapper.readTree(model.analyze(executionId, input, packets, imageInputs, false,
                            execution, screenshotProjects(activeClient, input, imageInputs), () -> false, activeClient));
                    auth.active(client.id());
                    var draft = result.remove("executionPlan");
                    if (draft instanceof ObjectNode plan) {
                        try {
                            var registered = store.planTransaction(() -> registerPlan(activeClient, input, null, result, plan));
                            result.set("executionPlan", registered);
                        } catch (RuntimeException failure) {
                            logPlanFailure(executionId, failure);
                        }
                    }
                    execution.complete(result.path("missingInformation").isEmpty() ? "SUCCEEDED" : "NEEDS_INFORMATION", null);
                    return new DirectResult(input.requestId(), ConsultAnalysisPublication.project(client, result));
                } catch (Exception error) {
                    execution.complete("FAILED", error instanceof ConsultBackendException known ? known.code() : "ANALYSIS_FAILED");
                    throw error;
                }
            }
        });
        try {
            Thread.ofVirtual().name("consult-direct-" + executionId).start(() -> {
                try { work.run(); }
                finally { slots.release(); }
            });
        } catch (RuntimeException | Error startFailure) {
            slots.release();
            throw startFailure;
        }
        try {
            return work.get(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS);
        } catch (java.util.concurrent.TimeoutException timeout) {
            work.cancel(true);
            requestCancellation(executionId);
            throw new ConsultBackendException(504, "ANALYSIS_TIMEOUT", "分析超时，可由调用方重新发起", true);
        } catch (InterruptedException interrupted) {
            work.cancel(true);
            requestCancellation(executionId);
            Thread.currentThread().interrupt();
            throw new ConsultBackendException(503, "EXECUTION_INTERRUPTED", "分析等待被中断", true);
        } catch (java.util.concurrent.ExecutionException failure) {
            if (failure.getCause() instanceof ConsultBackendException known) { throw known; }
            LOG.warn("Consult direct analysis failed execution={} kind={}", executionId, failure.getCause().getClass().getSimpleName());
            throw new ConsultBackendException(502, "ANALYSIS_FAILED", "分析未完成，可由调用方重新发起", true);
        }
    }

    private DirectResult awaitPersistentAnalysis(ConsultBackendStore.Client client, String raw) {
        var task = submit(client, raw);
        long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        while (List.of("QUEUED", "RUNNING", "CANCEL_REQUESTED").contains(task.status())) {
            if (System.nanoTime() >= deadline) {
                throw new ConsultBackendException(504, "EXTERNAL_ANALYSIS_PENDING", "任务已受理，请按原 requestId 查询结果，不要创建新的请求", true);
            }
            try { Thread.sleep(50); }
            catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new ConsultBackendException(503, "EXTERNAL_ANALYSIS_PENDING", "等待中断，请按原 requestId 查询结果", true);
            }
            auth.active(client.id());
            task = get(client, task.taskId());
        }
        if (task.result() == null) {
            if (task.error() != null && "INVALID_ANALYSIS_OUTPUT".equals(task.error().get("code"))) {
                var details = new java.util.LinkedHashMap<String, Object>(task.error());
                details.keySet().retainAll(List.of("validationReason", "validationField"));
                throw new ConsultBackendException(502, "INVALID_ANALYSIS_OUTPUT", message("INVALID_ANALYSIS_OUTPUT"), false, details);
            }
            throw new ConsultBackendException(409, task.error() == null ? "ANALYSIS_FAILED" : task.error().get("code").toString(),
                    "本次任务未产生有效结果，请查询原任务后处理", false);
        }
        return new DirectResult(task.requestId(), task.result());
    }

    synchronized void releaseVerifiedSession(String clientId, String taskId, String threadId, String outcome, String evidenceRef) {
        String actor = auth.administrator();
        ConsultBackendAuth.identifier(threadId, "threadId");
        ConsultBackendAuth.identifier(evidenceRef, "evidenceRef");
        if (!"NOT_STARTED".equals(outcome) && !"STOPPED".equals(outcome)) {
            throw ConsultBackendException.invalid("原生轮次必须已核实未发送或已停止");
        }
        var task = store.task(taskId).filter(candidate -> clientId.equals(candidate.clientId()))
                .orElseThrow(() -> new ConsultBackendException(404, "TASK_NOT_FOUND", "任务不存在或不属于该应用", false));
        if (!"FAILED".equals(task.status()) || !"EXTERNAL_SESSION_UNCERTAIN".equals(task.errorCode()) || running.containsKey(taskId)) {
            throw new ConsultBackendException(409, "EXTERNAL_SESSION_RECOVERY_CONFLICT", "任务状态不允许释放会话", false);
        }
        var session = store.findOccupiedExternalSession(clientId, taskId)
                .filter(value -> taskId.equals(value.activeTaskId()) && threadId.equals(value.threadId()))
                .orElseThrow(() -> new ConsultBackendException(409, "EXTERNAL_SESSION_RECOVERY_CONFLICT", "线程或占用任务已变化", false));
        if (!store.releaseStoppedExternalSession(session.id(), taskId)) {
            throw new ConsultBackendException(409, "EXTERNAL_SESSION_RECOVERY_CONFLICT", "任务已不再占用会话", false);
        }
        LOG.info("Consult external session manually reconciled task={} thread={} operator={} outcome={} evidenceRef={}",
                taskId, threadId, actor, outcome, evidenceRef);
    }

    public synchronized TaskView submit(ConsultBackendStore.Client client, String raw) {
        var input = parse(raw);
        authorize(client, input);
        String normalized;
        try { normalized = mapper.writeValueAsString(input); }
        catch (Exception error) { throw ConsultBackendException.invalid("无法读取请求内容"); }
        String hash = ConsultBackendAuth.hash(normalized);
        var existing = store.request(client.id(), input.requestId());
        if (existing.isPresent()) {
            if (!existing.get().inputHash().equals(hash)) throw new ConsultBackendException(409, "IDEMPOTENCY_CONFLICT", "相同 requestId 已用于不同内容", false);
            return view(client, existing.get());
        }
        if (input.externalUserId() != null) {
            if (store.externalUserPending(client.id(), input)) {
                throw new ConsultBackendException(409, "EXTERNAL_SESSION_BUSY", "该用户已有进行中任务，请先查询原任务", true);
            }
            var blockingTask = store.findExternalSession(client.id(), input.tenantId(), input.externalUserId())
                    .map(ConsultBackendStore.ExternalSession::activeTaskId);
            if (blockingTask.isPresent()) {
                throw new ConsultBackendException(409, "EXTERNAL_SESSION_UNCERTAIN", "原生会话仍有结果待核对的任务，禁止自动重放", false,
                        Map.of("blockingTaskId", blockingTask.get(), "reason", "NATIVE_TURN_OUTCOME_UNCONFIRMED"));
            }
        }
        // Existing request IDs are resolved above against the original caller input, before applying a new default.
        try { normalized = mapper.writeValueAsString(input.withDefaultMode()); }
        catch (Exception error) { throw ConsultBackendException.invalid("无法读取请求内容"); }
        images.resolve(client, input.attachmentIds(), false);
        if (!input.imageRefs().isEmpty()) { externalImages.requireAccess(client); }
        int unfinishedBeforeAdmission = store.unfinished(null);
        if (unfinishedBeforeAdmission >= 64 || store.unfinished(client.id()) >= 8) throw new ConsultBackendException(429, "TASK_LIMITED", "分析任务繁忙，请保留请求标识稍后重试", true);
        var task = new ConsultBackendStore.Task(UUID.randomUUID().toString(), client.id(), input.requestId(), hash,
                normalized, "QUEUED", null, null, System.currentTimeMillis(), null, null, null);
        images.admit(client, input.attachmentIds(), () -> store.insertTask(task));
        LOG.info("Consult backend admitted client={} request={} task={} unfinishedBeforeAdmission={}",
                client.id(), input.requestId(), task.id(), unfinishedBeforeAdmission);
        return view(client, store.task(task.id()).orElseThrow());
    }

    public TaskView get(ConsultBackendStore.Client client, String id) { return view(client, owned(client, id)); }

    public TaskView findRequest(ConsultBackendStore.Client client, String requestId) {
        return view(client, store.request(client.id(), requestId).orElseThrow(ConsultAnalysisService::notFound));
    }

    public TaskView cancel(ConsultBackendStore.Client client, String id) {
        var task = owned(client, id);
        store.cancel(task.id(), "CANCELLED_BY_CALLER");
        if (running.containsKey(id)) requestCancellation(id);
        return get(client, id);
    }

    private ConsultBackendStore.Task owned(ConsultBackendStore.Client client, String id) {
        return store.task(id).filter(t -> t.clientId().equals(client.id())).orElseThrow(ConsultAnalysisService::notFound);
    }

    private static ConsultBackendException notFound() { return new ConsultBackendException(404, "TASK_NOT_FOUND", "任务不存在或不在当前应用授权范围", false); }

    private void authorize(ConsultBackendStore.Client client, ConsultAnalysisInput input) {
        if (!client.tenantId().equals(input.tenantId())) throw new ConsultBackendException(403, "TENANT_NOT_ALLOWED", "企业不在应用授权范围", false);
        if (!auth.effectiveProjectIds().containsAll(input.systemIds())) throw new ConsultBackendException(403, "PROJECT_NOT_ALLOWED", "项目不在业务咨询可见范围", false);
        auth.validateProjects(input.systemIds());
    }

    private List<String> screenshotProjects(ConsultBackendStore.Client client, ConsultAnalysisInput input,
            ConsultAnalysisImages.Inputs images) {
        if (images.images().isEmpty() || !input.evidenceRefs().isEmpty() || !model.screenshotLookupEnabled(client.id())) {
            return List.of();
        }
        auth.active(client.id());
        var granted = auth.effectiveProjectIds();
        return input.systemIds().isEmpty() ? granted
                : input.systemIds().stream().filter(granted::contains).toList();
    }

    ConsultAnalysisInput parse(String raw) {
        if (raw == null || raw.length() > 100000) throw ConsultBackendException.invalid("请求超过 100000 字符");
        try { return mapper.readValue(raw, ConsultAnalysisInput.class).validated(); }
        catch (ConsultBackendException error) { throw error; }
        catch (Exception error) { throw ConsultBackendException.invalid("请求 JSON 无效，存在未知字段或缺少必要数据"); }
    }

    @EventListener(ApplicationReadyEvent.class)
    public void recover() { store.recover(); ready = true; }

    @Scheduled(fixedDelay = 1000, initialDelay = 1000)
    public synchronized void tick() {
        if (!ready) return;
        try { auth.requireEnabled(); } catch (ConsultBackendException disabled) { return; }
        for (var entry : running.entrySet()) {
            var task = store.task(entry.getKey()).orElseThrow();
            try { auth.active(task.clientId()); }
            catch (ConsultBackendException revoked) { store.cancel(task.id(), "CLIENT_REVOKED"); }
            if (task.startedAt() != null && System.currentTimeMillis() - task.startedAt() >= timeoutMs) store.cancel(task.id(), "ANALYSIS_TIMEOUT");
            if ("CANCEL_REQUESTED".equals(store.task(task.id()).orElseThrow().status())) requestCancellation(task.id());
        }
        for (var task : store.queued()) {
            if (!slots.tryAcquire()) return;
            if (!store.claim(task.id())) { slots.release(); continue; }
            var thread = Thread.ofVirtual().name("consult-analysis-" + task.id()).unstarted(() -> execute(task.id()));
            running.put(task.id(), thread);
            thread.start();
        }
    }

    private void execute(String id) {
        ConsultAnalysisTelemetry.Execution execution = null;
        try {
            var task = store.task(id).orElseThrow();
            if (!"RUNNING".equals(task.status())) { store.finish(id, "CANCELLED", null, "CANCELLED_BY_CALLER"); return; }
            var client = auth.active(task.clientId());
            var input = parse(task.input());
            execution = telemetry.start(client.id(), id, input, task.startedAt() - task.createdAt());
            execution.attribute("consult.mode", "ASYNC");
            authorize(client, input);
            List<ConsultAnalysisEvidence.Packet> packets;
            try (var stage = execution.stage("evidence")) {
                packets = evidence.collect(input);
                stage.success();
            }
            ConsultAnalysisImages.Inputs imageInputs;
            try (var stage = execution.stage("images")) {
                imageInputs = input.imageRefs().isEmpty() ? images.resolve(client, input.attachmentIds(), true)
                        : images.resolveExternal(client, input.imageRefs(), externalImages);
                stage.success();
            }
            if (!"RUNNING".equals(store.task(id).orElseThrow().status())) {
                store.finish(id, "CANCELLED", null, "CANCELLED_BY_CALLER");
                var stopped = store.task(id).orElseThrow();
                execution.complete(stopped.status(), stopped.errorCode());
                return;
            }
            String result = model.analyze(id, input, packets, imageInputs, true,
                    execution, screenshotProjects(client, input, imageInputs),
                    () -> !"RUNNING".equals(store.task(id).orElseThrow().status()), client);
            var current = store.task(id).orElseThrow();
            if (current.startedAt() != null && System.currentTimeMillis() - current.startedAt() >= timeoutMs) store.cancel(id, "ANALYSIS_TIMEOUT");
            // Credential expiry/revocation while generating must not publish a fresh successful result.
            auth.active(client.id());
            var response = (ObjectNode) mapper.readTree(result);
            String status = response.path("missingInformation").isEmpty() ? "SUCCEEDED" : "NEEDS_INFORMATION";
            try (var stage = execution.stage("persistence")) {
                finishWithPlan(client, input, id, status, response);
                stage.success();
            }
            var finished = store.task(id).orElseThrow();
            execution.complete(finished.status(), finished.errorCode());
        } catch (Exception error) {
            String code = error instanceof ConsultBackendException known ? known.code() : "ANALYSIS_FAILED";
            LOG.warn("Consult backend analysis failed task={} code={} kind={}", id, code, error.getClass().getSimpleName());
            String storedCode = code;
            if ("INVALID_ANALYSIS_OUTPUT".equals(code) && error instanceof ConsultBackendException known
                    && known.details().get("validationReason") instanceof String reason
                    && known.details().get("validationField") instanceof String field) {
                // Keep failed result_json empty, including when an older server reads the row.
                storedCode = code + "|" + reason + "|" + field;
            }
            store.finish(id, "FAILED", null, storedCode);
            if (execution != null) {
                var finished = store.task(id).orElseThrow();
                execution.complete(finished.status(), failureParts(finished.errorCode())[0]);
            }
        } finally {
            try {
                if (execution != null) {
                    execution.close();
                }
            } finally {
                running.remove(id);
                slots.release();
            }
        }
    }

    private void finishWithPlan(ConsultBackendStore.Client client, ConsultAnalysisInput input, String taskId,
            String status, ObjectNode response) {
        var draft = response.remove("executionPlan");
        String answer = response.toString();
        if (draft instanceof ObjectNode plan) {
            try {
                store.planTransaction(() -> {
                    if (store.finish(taskId, status, answer, null)) {
                        var published = response.deepCopy();
                        published.set("executionPlan", registerPlan(client, input, taskId, response, plan));
                        store.updateFinishedResult(taskId, published.toString());
                    }
                    return null;
                });
                return;
            } catch (RuntimeException failure) {
                logPlanFailure(taskId, failure);
            }
        }
        store.finish(taskId, status, answer, null);
    }

    private ObjectNode registerPlan(ConsultBackendStore.Client client, ConsultAnalysisInput input, String taskId,
            ObjectNode response, ObjectNode draft) {
        var canonical = draft.deepCopy();
        String issueKey = canonical.remove("issueKey").asText();
        String evidenceIds = canonical.remove("evidenceIds").toString();
        String sessionId = response.path("session").path("id").asText(null);
        var saved = store.registerExecutionPlan(client, input.requestId(), taskId, sessionId, canonical, issueKey, evidenceIds);
        try {
            var published = (ObjectNode) mapper.readTree(saved.json());
            published.put("id", saved.id());
            published.putObject("source").put("requestId", input.requestId()).put("taskId", saved.taskId())
                    .put("sessionId", saved.sessionId()).set("evidenceIds", mapper.readTree(saved.evidenceIds()));
            return published;
        } catch (com.fasterxml.jackson.core.JsonProcessingException invalid) {
            throw new IllegalStateException("咨询计划记录不可读", invalid);
        }
    }

    private static void logPlanFailure(String executionId, RuntimeException failure) {
        LOG.warn("Consult execution plan registration failed execution={} kind={}", executionId,
                failure.getClass().getSimpleName());
    }

    private TaskView view(ConsultBackendStore.Client client, ConsultBackendStore.Task t) {
        try {
            var input = parse(t.input());
            var result = t.result() == null ? null : mapper.readTree(t.result());
            Map<String, Object> error = null;
            var parts = failureParts(t.errorCode());
            String code = parts[0];
            if (code != null) {
                error = new java.util.LinkedHashMap<>(Map.of("code", code, "message", message(code),
                        "retryable", List.of("ANALYSIS_FAILED", "ANALYSIS_TIMEOUT", "EXECUTION_INTERRUPTED", "ANALYSIS_NOT_CONFIGURED").contains(code)));
                if ("EXTERNAL_SESSION_WRITER_BUSY".equals(code) || "EXTERNAL_SESSION_PREPARE_FAILED".equals(code)) {
                    error.put("manualRetryAllowed", true);
                }
                if (parts.length == 3) {
                    error.put("validationReason", parts[1]);
                    error.put("validationField", parts[2]);
                }
            }
            return new TaskView(t.id(), t.requestId(), input.problemId(), input.conversationId(), t.status(),
                    ConsultAnalysisPublication.project(client, result), error, t.createdAt(), t.startedAt(), t.finishedAt(), t.policyVersion(), input.attachmentIds(), input.externalUserId());
        } catch (ConsultBackendException e) { throw e; }
        catch (Exception e) { throw new IllegalStateException("分析任务记录不可读", e); }
    }

    private static String[] failureParts(String code) {
        return code != null && code.startsWith("INVALID_ANALYSIS_OUTPUT|") ? code.split("\\|", 3) : new String[]{code};
    }

    private static String message(String code) {
        return switch (code) {
            case "EXTERNAL_SESSION_UNCERTAIN" -> "原生执行或线程身份未确认，请核对原任务与线程，不要自动重发";
            case "EXTERNAL_SESSION_WRITER_BUSY" -> "原生会话被其他连接占用，本轮未发送；释放该连接后可手动重试";
            case "EXTERNAL_SESSION_PREPARE_FAILED" -> "原生会话准备失败，本轮未发送；请核对原线程后手动重试";
            case "EXTERNAL_SESSION_ACCOUNT_CHANGED" -> "咨询默认账号已变化，原生历史未跨账号续接";
            case "EXTERNAL_SESSION_SCOPE_CHANGED" -> "应用授权系统已变化，历史上下文需核对后再使用";
            case "ANALYSIS_TIMEOUT" -> "分析超时，问题已保留；重试须使用新 requestId";
            case "EXECUTION_INTERRUPTED" -> "上次执行被中断，未自动重发；可显式发起新任务";
            case "CANCELLED_BY_CALLER" -> "调用方已请求取消，请以任务最终状态为准";
            case "CLIENT_REVOKED", "INVALID_CLIENT_TOKEN" -> "应用授权已失效，请联系管理员";
            case "INVALID_ANALYSIS_OUTPUT" -> "模型结果未通过结构或证据校验，未作为分析结果发布";
            case "ANALYSIS_NOT_CONFIGURED" -> "咨询默认账号或引擎尚未就绪，请联系管理员";
            case "ATTACHMENT_EXPIRED" -> "原图已过期，请重新上传并使用新 requestId；原任务和结果保留";
            case "ATTACHMENT_RETENTION_LIMIT" -> "原图已达到保留期限，请重新上传并使用新 requestId；原任务和结果保留";
            case "ATTACHMENT_NOT_FOUND" -> "原图不存在或不在当前应用企业范围，请核对上传结果";
            case "IMAGE_NOT_READABLE" -> "模型无法读取原图，请提供清晰的静态 PNG/JPEG 后重新提交";
            case "IMAGE_SOURCE_NOT_ALLOWED" -> "应用未配置原图读取来源，请联系管理员";
            case "IMAGE_SOURCE_UNAVAILABLE" -> "暂时无法从应用读取原图，核对后请用新 requestId 发起重试";
            case "IMAGE_DIGEST_MISMATCH" -> "原图与提交摘要不一致，请核对应用图片版本";
            case "IMAGES_TOO_LARGE" -> "原图为空或超过图片大小限制";
            case "IMAGE_MODEL_UNSUPPORTED" -> "当前咨询模型未声明图像输入能力，请管理员核对账号的模型目录后重试";
            default -> "分析未完成，问题已保留；请核对输入或联系管理员";
        };
    }

    @PreDestroy public synchronized void close() {
        ready = false;
        running.forEach((id, thread) -> { store.cancel(id, "EXECUTION_INTERRUPTED"); requestCancellation(id); });
    }

    private void requestCancellation(String id) {
        telemetry.cancellationRequested(id);
        try { model.cancel(id); }
        catch (RuntimeException error) { LOG.warn("Consult analysis cancellation unconfirmed task={} kind={}", id, error.getClass().getSimpleName()); }
    }
}
