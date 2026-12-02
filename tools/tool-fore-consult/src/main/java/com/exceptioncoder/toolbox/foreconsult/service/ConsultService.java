package com.exceptioncoder.toolbox.foreconsult.service;

import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.foreconsult.api.dto.ArchiveRequest;
import com.exceptioncoder.toolbox.foreconsult.api.dto.StartSessionRequest;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultFeedback;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultProblemCategory;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultRecognitionStatus;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultSession;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultTurn;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultFeedbackRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultSessionRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultTurnExtractionRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultTurnRepository;
import com.exceptioncoder.toolbox.foreconsult.service.orchestration.ConsultOrchestrationPipeline;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.springframework.http.HttpStatus.CONFLICT;
import static org.springframework.http.HttpStatus.NOT_FOUND;

/**
 * 业务系统咨询归档服务：只负责会话生命周期的建/关联/归档/查询/删除，不含回答引擎
 * （回答由复用的 claude-chat 悬浮会话完成）。归档过程容错——写库/解析异常时把会话降级为
 * FAILED 并记录原因，不把异常抛回前端，避免用户结束咨询时因归档失败而丢失可用对话。
 */
@Service
public class ConsultService {

    private static final Logger log = LoggerFactory.getLogger(ConsultService.class);
    private static final DateTimeFormatter QUESTION_TITLE_DATE_FORMATTER =
            DateTimeFormatter.ofPattern("yyMMdd").withZone(ZoneOffset.UTC);
    private static final Pattern QUESTION_TITLE_PREFIX = Pattern.compile("^(\\d{6})-");
    private static final Pattern TRACE_ID = Pattern.compile("^[0-9a-fA-F]{32}$");
    private static final int RECOGNITION_LIST_LIMIT = 12;
    private static final int RECOGNITION_ITEM_LENGTH_LIMIT = 240;
    private static final Set<String> RECOGNITION_EVIDENCE = Set.of(
            "USER_SELECTION", "MODULE_CATALOG", "MENU_KNOWLEDGE", "CORE_SPEC",
            "GRAPHIFY", "SOURCE_CODE", "DDL", "RUNTIME_DATA");

    private final ConsultSessionRepository sessionRepo;
    private final ConsultTurnRepository turnRepo;
    private final ConsultFeedbackRepository feedbackRepo;
    private final ConsultTurnExtractionRepository extractionRepo;
    private final BusinessConsultModelPolicyService modelPolicyService;
    private final ObjectMapper mapper = new ObjectMapper();

    public ConsultService(ConsultSessionRepository sessionRepo, ConsultTurnRepository turnRepo,
                          ConsultFeedbackRepository feedbackRepo,
                          ConsultTurnExtractionRepository extractionRepo,
                          BusinessConsultModelPolicyService modelPolicyService) {
        this.sessionRepo = sessionRepo;
        this.turnRepo = turnRepo;
        this.feedbackRepo = feedbackRepo;
        this.extractionRepo = extractionRepo;
        this.modelPolicyService = modelPolicyService;
    }

    /** 保存/更新某轮回答的评分反馈（按 sessionId+turnIndex upsert）。 */
    public ConsultFeedback saveFeedback(String sessionId, int turnIndex, com.exceptioncoder.toolbox.foreconsult.api.dto.FeedbackRequest req) {
        requireAccessibleSession(sessionId);
        long now = System.currentTimeMillis();
        ConsultFeedback f = ConsultFeedback.builder()
                .sessionId(sessionId)
                .turnIndex(turnIndex)
                .rating(req.rating() != null && req.rating().equalsIgnoreCase("GOOD") ? "GOOD" : "BAD")
                .category(blankToNull(req.category()))
                .reason(blankToNull(req.reason()))
                .correctAnswer(blankToNull(req.correctAnswer()))
                .createdAt(now)
                .updatedAt(now)
                .build();
        feedbackRepo.upsert(f);
        return f;
    }

    public List<ConsultFeedback> feedbackOf(String sessionId) {
        requireAccessibleSession(sessionId);
        return feedbackRepo.findBySession(sessionId);
    }

    private static String blankToNull(String s) {
        return s == null || s.isBlank() ? null : s.trim();
    }

    /** 启动咨询会话：落一条 PENDING 记录。 */
    public ConsultSession startSession(StartSessionRequest req, String promptSnapshot) {
        String canonical = ConsultEvidenceRouteService.canonicalSystem(req.systemName());
        List<String> systems = canonical == null ? List.of() : List.of(canonical);
        return startSession(req, promptSnapshot,
                new ConsultEvidenceRouteResolution(systems, "[]", "未命中已确认的跨系统数据归属。", List.of()));
    }

    public ConsultSession startSession(StartSessionRequest req, String promptSnapshot,
                                       ConsultEvidenceRouteResolution evidenceRoute) {
        return startSession(req, promptSnapshot, evidenceRoute, UUID.randomUUID().toString());
    }

    /** 延续咨询使用客户端持久化的目标 UUID；主键保证重试不会生成多份咨询。 */
    public ConsultSession startSession(StartSessionRequest req, String promptSnapshot,
                                       ConsultEvidenceRouteResolution evidenceRoute, String sessionId) {
        String currentUserId = AuthContext.current()
                .map(AuthPrincipal::userId)
                .map(String::valueOf)
                .orElseGet(() -> blankToNull(req.userId()));
        ConsultSession s = ConsultSession.builder()
                .sessionId(sessionId)
                .userId(currentUserId)
                .questionTitle(req.questionTitle().trim())
                .systemName(req.systemName())
                .systemSourcePath(req.systemSourcePath())
                .moduleNames(serializeModules(req.moduleNames()))
                .promptSnapshot(promptSnapshot)
                .role(req.role() != null && !req.role().isBlank() ? req.role() : "IT")
                .engine("claude".equalsIgnoreCase(req.engine()) ? "claude" : "codex")
                .model(modelPolicyService.resolveForCurrentUser(req.model()))
                .codexReasoningEffort(blankToNull(req.codexReasoningEffort()))
                .codexSpeed(blankToNull(req.codexSpeed()))
                .codexHome(modelPolicyService.resolveCodexHome())
                .orchestrationVersion(ConsultOrchestrationPipeline.normalizeVersion(req.orchestrationVersion()))
                .evidenceSystems(serializeModules(evidenceRoute == null ? List.of() : evidenceRoute.evidenceSystems()))
                .evidenceRouteSnapshot(evidenceRoute == null ? "[]" : evidenceRoute.snapshot())
                .parseStatus("NONE")
                .archiveStatus("PENDING")
                .createdAt(System.currentTimeMillis())
                .build();
        sessionRepo.insert(s);
        return s;
    }

    /** 幂等绑定 claude-chat 会话；咨询与底层会话均不允许改绑或复用。 */
    public synchronized ConsultSession linkDevSession(String sessionId, String devSessionId) {
        ConsultSession s = requireAccessibleSession(sessionId);
        if (sessionRepo.existsOtherByDevSessionId(sessionId, devSessionId)) {
            throw new ResponseStatusException(CONFLICT, "底层会话已关联其他咨询");
        }
        if (devSessionId.equals(s.getDevSessionId())) {
            return s;
        }
        if (s.getDevSessionId() != null && !s.getDevSessionId().isBlank()) {
            throw new ResponseStatusException(CONFLICT, "咨询会话已关联其他底层会话");
        }
        try {
            if (sessionRepo.bindDevSessionIdIfAbsent(sessionId, devSessionId) != 1) {
                throw new ResponseStatusException(CONFLICT, "咨询会话关联已变更，请刷新后重试");
            }
        } catch (DataIntegrityViolationException error) {
            throw new ResponseStatusException(CONFLICT, "底层会话已关联其他咨询", error);
        }
        s.setDevSessionId(devSessionId);
        return s;
    }

    /**
     * 结束咨询并归档（一次性提交本次会话全部轮次）。容错：轮次写库或状态更新失败时，
     * 会话降级为 FAILED 并记录原因，方法本身不抛异常（会话不存在除外）。
     */
    public ConsultSession archive(String sessionId, ArchiveRequest req) {
        ConsultSession s = requireAccessibleSession(sessionId);
        requireMatchingDevSession(s, req.devSessionId());
        long now = System.currentTimeMillis();
        try {
            writeTurns(s, req.turns(), now);
            String parseStatus = req.parseStatus() != null && !req.parseStatus().isBlank()
                    ? req.parseStatus() : "NONE";
            sessionRepo.markArchived(sessionId, req.rawReferenceJson(), parseStatus, now);
            return requireAccessibleSession(sessionId);
        } catch (Exception e) {
            log.warn("[fore-consult] 会话 {} 归档失败，降级为 FAILED: {}", sessionId, e.getMessage(), e);
            try {
                sessionRepo.markFailed(sessionId, truncate(e.getMessage()), now);
            } catch (Exception ignore) {
                // 连状态更新都失败时不再抛出，保持接口对前端幂等可重试。
            }
            return sessionRepo.findById(sessionId).orElse(s);
        }
    }

    /**
     * 进行中增量落库：把当前对话轮次写进库但**保持 PENDING**（不结束、不置 SUCCESS/ended_at），
     * 让同一用户在其它电脑（以及管理员）也能从库里查看进行中的对话内容。容错，失败忽略。
     */
    public ConsultSession syncTurns(String sessionId, ArchiveRequest req) {
        ConsultSession s = requireAccessibleSession(sessionId);
        requireMatchingDevSession(s, req.devSessionId());
        try {
            writeTurns(s, req.turns(), System.currentTimeMillis());
            sessionRepo.updateSyncedRaw(sessionId, req.rawReferenceJson());
        } catch (Exception e) {
            log.warn("[fore-consult] 会话 {} 增量同步失败（忽略）: {}", sessionId, e.getMessage());
        }
        return sessionRepo.findById(sessionId).orElse(s);
    }

    private static void requireMatchingDevSession(ConsultSession session, String requestDevSessionId) {
        String expected = blankToNull(session.getDevSessionId());
        String actual = blankToNull(requestDevSessionId);
        if (actual != null && !actual.equals(expected)) {
            throw new ResponseStatusException(CONFLICT, "对话内容不属于当前咨询会话");
        }
    }

    /** 整表替换写入本次会话的轮次（归档与增量同步共用）。 */
    private void writeTurns(ConsultSession session, List<ArchiveRequest.TurnItem> turns, long now) {
        String sessionId = session.getSessionId();
        Map<Integer, ConsultTurn> previous = turnRepo.findBySession(sessionId).stream()
                .collect(java.util.stream.Collectors.toMap(ConsultTurn::getTurnIndex, turn -> turn));
        turnRepo.deleteBySession(sessionId);
        List<ArchiveRequest.TurnItem> items = turns != null ? turns : List.of();
        items.stream()
                .map(ArchiveRequest.TurnItem::question)
                .filter(question -> question != null && !question.isBlank())
                .findFirst()
                .map(ConsultService::deriveQuestionTitle)
                .ifPresent(title -> sessionRepo.updateQuestionTitleIfEmpty(sessionId, title));
        int seq = 1;
        for (ArchiveRequest.TurnItem item : items) {
            int index = item.turnIndex() > 0 ? item.turnIndex() : seq;
            ConsultTurnRepository.TraceBinding traceBinding = turnRepo.findTraceBinding(sessionId, index).orElse(null);
            boolean hasRecognition = "v4".equalsIgnoreCase(session.getOrchestrationVersion());
            turnRepo.insert(ConsultTurn.builder()
                    .turnId(traceBinding == null ? UUID.randomUUID().toString() : traceBinding.turnId())
                    .sessionId(sessionId)
                    .turnIndex(index)
                    .question(item.question())
                    .answer(item.answer())
                    .refMenuPaths(normalizeJsonList(item.refMenuPaths()))
                    .refGraphifyNodes(item.refGraphifyNodes())
                    .refDomainKnowledge(item.refDomainKnowledge())
                    .recognizedSystemName(hasRecognition ? session.getSystemName() : null)
                    .recognizedModuleNames(serializeStringList(normalizeRecognitionList(item.recognizedModuleNames())))
                    .problemCategory(ConsultProblemCategory.normalize(item.problemCategory()))
                    .recognitionStatus(hasRecognition
                            ? ConsultRecognitionStatus.normalize(item.recognitionStatus()) : null)
                    .recognitionEvidence(serializeStringList(normalizeRecognitionEvidence(item.recognitionEvidence())))
                    .traceId(firstTraceId(traceBinding == null ? null : traceBinding.traceId(), item.traceId()))
                    .attachments(turnAttachments(item, previous.get(index)))
                    .createdAt(turnCreatedAt(item, previous.get(index), now))
                    .build());
            seq++;
        }
    }

    /** 消息原始时间用于历史统计；旧客户端同步同一问题时不将它重新计为本日提问。 */
    private long turnCreatedAt(ArchiveRequest.TurnItem item, ConsultTurn previous, long now) {
        if (item.createdAt() != null && item.createdAt() > 0 && item.createdAt() <= now) {
            return item.createdAt();
        }
        if (previous != null && java.util.Objects.equals(previous.getQuestion(), item.question())) {
            return previous.getCreatedAt();
        }
        return now;
    }

    private String firstTraceId(String serverTraceId, String clientTraceId) {
        String serverValue = normalizeTraceId(serverTraceId);
        return serverValue != null ? serverValue : normalizeTraceId(clientTraceId);
    }

    private List<String> normalizeRecognitionList(List<String> values) {
        if (values == null || values.isEmpty()) {
            return List.of();
        }
        LinkedHashSet<String> normalized = new LinkedHashSet<>();
        for (String value : values) {
            if (value == null || value.isBlank()) {
                continue;
            }
            String item = value.replaceAll("\\s+", " ").trim();
            normalized.add(item.length() <= RECOGNITION_ITEM_LENGTH_LIMIT
                    ? item : item.substring(0, RECOGNITION_ITEM_LENGTH_LIMIT));
            if (normalized.size() >= RECOGNITION_LIST_LIMIT) {
                break;
            }
        }
        return List.copyOf(normalized);
    }

    private List<String> normalizeRecognitionEvidence(List<String> values) {
        return normalizeRecognitionList(values).stream()
                .map(String::toUpperCase)
                .filter(RECOGNITION_EVIDENCE::contains)
                .toList();
    }

    private String normalizeJsonList(String json) {
        if (json == null || json.isBlank()) {
            return null;
        }
        try {
            List<String> values = mapper.readValue(json,
                    mapper.getTypeFactory().constructCollectionType(List.class, String.class));
            return serializeStringList(normalizeRecognitionList(values));
        } catch (Exception e) {
            log.warn("[fore-consult] 菜单路径识别结果无效，已忽略: {}", e.getMessage());
            return null;
        }
    }

    private static String normalizeTraceId(String value) {
        if (value == null || !TRACE_ID.matcher(value.trim()).matches()) {
            return null;
        }
        return value.trim().toLowerCase(java.util.Locale.ROOT);
    }

    private String serializeStringList(List<String> values) {
        if (values == null || values.isEmpty()) {
            return null;
        }
        try {
            return mapper.writeValueAsString(values);
        } catch (Exception e) {
            log.warn("[fore-consult] 识别列表序列化失败: {}", e.getMessage());
            return null;
        }
    }

    private static String deriveQuestionTitle(String question) {
        String normalized = question.replaceAll("\\s+", " ").trim();
        return normalized.length() <= 40 ? normalized : normalized.substring(0, 39) + "…";
    }

    public List<ConsultSession> listRecent(int limit) {
        return AuthContext.current()
                .filter(principal -> !principal.hasAnyRole("ADMIN"))
                .map(principal -> sessionRepo.findRecentByUserId(String.valueOf(principal.userId()), limit))
                .orElseGet(() -> sessionRepo.findRecent(limit));
    }

    /** 管理员的默认恢复也只选择本人，历史列表的管理权限保持不变。 */
    public List<ConsultSession> listOwnRecent(int limit) {
        return AuthContext.current()
                .map(principal -> sessionRepo.findRecentByUserId(String.valueOf(principal.userId()), limit))
                .orElseGet(List::of);
    }

    public Map<String, Integer> turnCounts(List<String> sessionIds) {
        return turnRepo.countBySessions(sessionIds);
    }

    public Map<String, String> creatorNames(List<String> userIds) {
        return sessionRepo.findCreatorNamesByUserIds(userIds);
    }

    public ConsultSession get(String sessionId) {
        return requireAccessibleSession(sessionId);
    }

    /** 重命名问题标题正文，并保留或按创建时间补齐 UTC 日期前缀。 */
    public ConsultSession renameQuestionTitle(String sessionId, String title) {
        ConsultSession session = requireAccessibleSession(sessionId);
        Matcher prefixMatcher = QUESTION_TITLE_PREFIX.matcher(
                session.getQuestionTitle() != null ? session.getQuestionTitle() : "");
        String datePrefix = prefixMatcher.find()
                ? prefixMatcher.group(1)
                : QUESTION_TITLE_DATE_FORMATTER.format(Instant.ofEpochMilli(session.getCreatedAt()));
        String questionTitle = datePrefix + "-" + title.trim();
        sessionRepo.updateQuestionTitle(sessionId, questionTitle);
        session.setQuestionTitle(questionTitle);
        return session;
    }

    public List<ConsultTurn> turnsOf(String sessionId) {
        requireAccessibleSession(sessionId);
        return turnRepo.findBySession(sessionId);
    }

    /** 删除会话及其全部轮次与反馈。 */
    public void delete(String sessionId) {
        requireAccessibleSession(sessionId);
        turnRepo.deleteBySession(sessionId);
        feedbackRepo.deleteBySession(sessionId);
        // 抽取台账随会话走：留着会让同 id 的新会话（极端情况）命中旧指纹而被误跳过
        extractionRepo.deleteBySession(sessionId);
        sessionRepo.delete(sessionId);
    }

    private ConsultSession requireAccessibleSession(String sessionId) {
        ConsultSession session = sessionRepo.findById(sessionId)
                .orElseThrow(() -> notFound(sessionId));
        AuthContext.current().ifPresent(principal -> {
            boolean admin = principal.hasAnyRole("ADMIN");
            boolean owner = String.valueOf(principal.userId()).equals(session.getUserId());
            if (!admin && !owner) {
                // 对非本人会话统一按不存在处理，避免通过 UUID 探测他人的咨询记录。
                throw notFound(sessionId);
            }
        });
        return session;
    }

    private static ResponseStatusException notFound(String sessionId) {
        return new ResponseStatusException(NOT_FOUND, "咨询会话不存在: " + sessionId);
    }

    private String serializeModules(List<String> modules) {
        if (modules == null || modules.isEmpty()) {
            return null;
        }
        try {
            return mapper.writeValueAsString(modules);
        } catch (Exception e) {
            log.warn("[fore-consult] moduleNames 序列化失败: {}", e.getMessage());
            return null;
        }
    }

    private String turnAttachments(ArchiveRequest.TurnItem item, ConsultTurn previous) {
        // 刷新后的旧客户端可能漏传引用。只在轮序、原消息时间和正文均匹配时复用已保存的附件。
        if (item.attachments() == null && previous != null && item.createdAt() != null
                && item.createdAt() == previous.getCreatedAt()
                && java.util.Objects.equals(item.question(), previous.getQuestion())) {
            return previous.getAttachments();
        }
        if (item.attachments() == null || item.attachments().isEmpty()) {
            return null;
        }
        try {
            return mapper.writeValueAsString(item.attachments());
        } catch (Exception e) {
            log.warn("[fore-consult] 附件序列化失败: {}", e.getMessage());
            return null;
        }
    }

    private static String truncate(String msg) {
        if (msg == null) {
            return "未知错误";
        }
        return msg.length() > 500 ? msg.substring(0, 500) : msg;
    }
}
