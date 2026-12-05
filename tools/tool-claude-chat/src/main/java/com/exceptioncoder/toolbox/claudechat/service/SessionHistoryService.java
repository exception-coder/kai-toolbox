package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView;
import com.exceptioncoder.toolbox.claudechat.api.dto.HistorySessionView;
import com.exceptioncoder.toolbox.claudechat.api.dto.SessionUsageView;
import com.exceptioncoder.toolbox.claudechat.repository.SessionAliasRepository;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessagePage;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;

/**
 * 磁盘历史会话扫描：复刻插件「历史会话」选择器。
 *
 * Claude Code 把每个会话的 transcript 落在 ~/.claude/projects/&lt;编码cwd&gt;/&lt;sessionId&gt;.jsonl。
 * cwd 编码规则：非字母数字字符全替换为 '-'（D:\Users\zhang\IdeaProjects → D--Users-zhang-IdeaProjects）。
 *
 * Windows 下 D: 与 d: 会编码成不同目录名，导致 Claude Code 自带 /resume 漏列；
 * 本服务对项目目录名做大小写不敏感匹配并合并所有变体（含 _backup_…_cwdfix）。
 */
@Slf4j
@Service
public class SessionHistoryService {

    /** 标题扫描的最大行数，超过仍未命中首条 user 文本就放弃 */
    private static final int TITLE_SCAN_LINES = 500;
    private static final int TITLE_MAX_CHARS = 60;
    private static final String CODEX_CONTINUATION_PREFIX =
            "This session is being continued from a previous conversation that ran out of context.";
    private static final String CODEX_CONTINUATION_END =
            "Pick up the last task as if the break never happened.";
    private static final long TRANSCRIPT_INDEX_TTL_NANOS = 15_000_000_000L;

    private final ObjectMapper mapper;
    private final SessionAliasRepository aliasRepo;
    private final AntigravityHistoryReader antigravityHistory;
    private final CodexHistoryReader codexHistory;
    private final CodexHistoryTailReader codexTail;
    private volatile LocalTranscriptIndex localTranscriptIndex;
    private final Map<Path, CodexRolloutIndex> codexIndexByRoot = new java.util.concurrent.ConcurrentHashMap<>();

    public SessionHistoryService(ObjectMapper mapper, SessionAliasRepository aliasRepo) {
        this.mapper = mapper;
        this.aliasRepo = aliasRepo;
        this.antigravityHistory = AntigravityHistoryReader.forCurrentUser(mapper);
        this.codexHistory = new CodexHistoryReader(mapper);
        this.codexTail = new CodexHistoryTailReader(mapper);
    }

    /** 留空 cwd 时跨所有项目目录列出的最近会话上限（控制解析量） */
    private static final int ALL_LIMIT = 60;
    /** 指定 cwd 时单项目目录的会话上限 */
    private static final int DIR_LIMIT = 200;

    /**
     * 列出历史会话。
     * cwd 留空 → 跨 ~/.claude/projects 所有项目目录列最近会话（每条带各自真实 cwd）；
     * cwd 指定 → 仅该目录（大小写不敏感合并变体）。
     */
    public List<HistorySessionView> list(String cwd) {
        Path root = Path.of(System.getProperty("user.home"), ".claude", "projects");
        boolean all = (cwd == null || cwd.isBlank());
        String target = all ? null : encode(cwd.trim());
        int limit = all ? ALL_LIMIT : DIR_LIMIT;

        // 1) 选目录：全部 or 匹配目标
        List<Path> dirs = new ArrayList<>();
        try (Stream<Path> s = Files.isDirectory(root) ? Files.list(root) : Stream.empty()) {
            s.filter(Files::isDirectory)
             .filter(d -> !"_trash".equals(d.getFileName().toString()))
             .filter(d -> all || matchesProject(d.getFileName().toString(), target))
             .forEach(dirs::add);
        } catch (IOException e) {
            log.warn("[claude-chat] 扫描历史会话失败：{}", e.getMessage());
            log.warn("[claude-chat] Claude 历史扫描失败，继续读取其他引擎：{}", e.getMessage());
        }

        // 2) 汇总所有 *.jsonl + mtime（不解析，仅取文件时间，廉价）
        List<FileMeta> files = new ArrayList<>();
        for (Path dir : dirs) {
            try (Stream<Path> s = Files.list(dir)) {
                s.filter(p -> p.getFileName().toString().endsWith(".jsonl"))
                 .forEach(p -> {
                     try {
                         files.add(new FileMeta(p, Files.getLastModifiedTime(p).toMillis()));
                     } catch (IOException ignore) {
                     }
                 });
            } catch (IOException ignore) {
            }
        }

        // 3) 按 mtime 倒序，只解析前 limit 个，控制开销
        files.sort(Comparator.comparingLong(FileMeta::mtime).reversed());

        // 4) 解析标题/cwd，按 sdkSessionId 去重（首次=最新，保留）；有别名优先作标题
        Map<String, String> aliases = aliasRepo.findAll();
        Map<String, HistorySessionView> bySid = new LinkedHashMap<>();
        for (FileMeta fm : files) {
            if (bySid.size() >= limit) break;
            String sid = stripExt(fm.path().getFileName().toString());
            if (bySid.containsKey(sid)) continue;
            try {
                Parsed p = parse(fm.path());
                String title = aliases.getOrDefault(sid, p.title());
                bySid.put(sid, new HistorySessionView(sid, p.cwd(), title, fm.mtime(), p.messageCount()));
            } catch (IOException e) {
                log.debug("[claude-chat] 读取 {} 失败：{}", fm.path(), e.getMessage());
            }
        }
        for (HistorySessionView item : antigravityHistory.list(cwd, aliases, limit)) {
            bySid.putIfAbsent(item.sdkSessionId(), item);
        }
        return bySid.values().stream()
                .sorted(Comparator.comparingLong(HistorySessionView::lastModified).reversed())
                .limit(limit)
                .toList();
    }

    private record FileMeta(Path path, long mtime) {}

    /** 非字母数字字符全替换为 '-'，与 Claude Code 的项目目录命名一致。 */
    public String encode(String cwd) {
        return cwd.replaceAll("[^a-zA-Z0-9]", "-");
    }

    /** 大小写不敏感匹配，并接受 _backup_<target>_cwdfix 这类备份变体。 */
    private boolean matchesProject(String dirName, String target) {
        String n = dirName;
        if (n.startsWith("_backup_")) n = n.substring("_backup_".length());
        if (n.endsWith("_cwdfix")) n = n.substring(0, n.length() - "_cwdfix".length());
        return n.equalsIgnoreCase(target);
    }

    private record Parsed(String title, String cwd, int messageCount) {}

    /** 单次顺序读：命中首条 user 文本作标题后停止 JSON 解析，剩余行只计数。 */
    private Parsed parse(Path jsonl) throws IOException {
        String title = null;
        String cwd = null;
        int lines = 0;
        try (BufferedReader r = Files.newBufferedReader(jsonl, StandardCharsets.UTF_8)) {
            String line;
            while ((line = r.readLine()) != null) {
                lines++;
                if (title != null) continue; // 标题已得，后续只计数
                if (lines > TITLE_SCAN_LINES) continue;
                if (!line.contains("\"user\"")) continue;
                try {
                    JsonNode node = mapper.readTree(line);
                    if (cwd == null && node.hasNonNull("cwd")) {
                        cwd = node.get("cwd").asText();
                    }
                    if (!"user".equals(node.path("type").asText())) continue;
                    String text = extractText(node.path("message").path("content"));
                    if (text != null && !text.isBlank()) {
                        title = truncate(text.strip());
                    }
                } catch (Exception ignore) {
                    // 非法行跳过
                }
            }
        }
        return new Parsed(title == null ? "（无标题）" : title, cwd, lines);
    }

    private String extractText(JsonNode content) {
        if (content.isTextual()) {
            return content.asText();
        }
        if (content.isArray()) {
            for (JsonNode block : content) {
                if ("text".equals(block.path("type").asText())) {
                    return block.path("text").asText();
                }
            }
        }
        return null;
    }

    private static String truncate(String s) {
        return s.length() > TITLE_MAX_CHARS ? s.substring(0, TITLE_MAX_CHARS) + "…" : s;
    }

    private static String stripExt(String name) {
        int i = name.lastIndexOf('.');
        return i > 0 ? name.substring(0, i) : name;
    }

    // ===== 历史消息分页读取 =====

    /**
     * 读取某会话 transcript 的消息，按行游标向前分页。
     * before 为空取最近 limit 条；before=k 取 [max(0,k-limit), k)。
     * nextBefore = 本批最早条目的全局索引（>0 还有更早，0 到顶）。
     */
    public MessagePage readMessages(String cwd, String sdkSessionId, Integer before, int limit) {
        return readMessages(cwd, sdkSessionId, null, before, limit);
    }

    /** 新客户端的尾部优先读取；旧整数游标及其他引擎保留原协议。 */
    public MessagePage readCursorMessages(String cwd, String sdkSessionId, String codexHome,
                                         Integer before, String cursor, int limit) {
        if (before != null && cursor != null) {
            throw new org.springframework.web.server.ResponseStatusException(
                    org.springframework.http.HttpStatus.BAD_REQUEST, "不能混用历史分页游标");
        }
        if (before != null || findTranscript(cwd, sdkSessionId) != null) {
            if (cursor != null) {
                throw CodexHistoryCursor.stale();
            }
            return readMessages(cwd, sdkSessionId, codexHome, before, limit);
        }
        Path rollout = findCodexRollout(sdkSessionId, codexHome);
        if (rollout == null) {
            if (cursor != null) {
                throw CodexHistoryCursor.stale();
            }
            return readMessages(cwd, sdkSessionId, codexHome, null, limit);
        }
        try {
            return codexTail.page(rollout, cursor, limit);
        } catch (IOException failure) {
            throw new java.io.UncheckedIOException("读取最近历史消息失败", failure);
        }
    }

    /**
     * Read history using the CODEX_HOME that created the session. CODEX_HOME controls
     * both authentication/configuration and the sessions directory.
     */
    public MessagePage readMessages(String cwd, String sdkSessionId, String codexHome,
                                    Integer before, int limit) {
        // 先按 Claude transcript（~/.claude/projects）定位；找不到再回退 Codex rollout（~/.codex/sessions）。
        // 两端 sessionId 命名空间不重叠（Codex 为 rollout 文件名尾部的 UUID），故无需引擎入参即可消歧。
        boolean hasSid = sdkSessionId != null && !sdkSessionId.isBlank();
        List<ChatMessageView> all;
        Path jsonl = findTranscript(cwd, sdkSessionId);
        try {
            if (jsonl != null) {
                all = parseAll(jsonl);
            } else {
                Path rollout = findCodexRollout(sdkSessionId, codexHome);
                if (rollout != null) {
                    return codexHistory.page(rollout, null, before, limit);
                } else if (antigravityHistory.exists(sdkSessionId)) {
                    all = antigravityHistory.readMessages(sdkSessionId);
                } else {
                    // 有 sid 却三处都找不到文件 = 记录已丢失（区别于新会话本就没 sid）
                    return hasSid ? MessagePage.missing() : MessagePage.empty();
                }
            }
        } catch (IOException e) {
            throw new java.io.UncheckedIOException("读取历史消息失败: " + sdkSessionId, e);
        }
        return paginate(all, before, limit);
    }

    /**
     * 读取公开评审产生的新消息，不返回 FULL_FORK 从开发线程继承的旧消息和工具记录。
     *
     * <p>Codex {@code thread/fork} 会把继承历史重新写入新 rollout，并给这些旧事件赋予接近分叉时刻的
     * 外层时间戳，所以不能再用 review.createdAt 作为边界。真正的评审轮次会携带平台分配的唯一评审 cwd；
     * 以首个匹配该 cwd 的 {@code turn_context} 作为结构边界，不受时钟、历史压缩或刷新影响。</p>
     */
    public MessagePage readReviewMessages(String reviewCwd, String sdkSessionId, String codexHome,
                                          Integer before, int limit) {
        boolean hasSid = sdkSessionId != null && !sdkSessionId.isBlank();
        Path rollout = findCodexRollout(sdkSessionId, codexHome);
        if (rollout == null) return hasSid ? MessagePage.missing() : MessagePage.empty();
        try {
            return codexHistory.page(rollout, reviewCwd, before, limit);
        } catch (IOException e) {
            throw new java.io.UncheckedIOException("读取评审历史失败: " + sdkSessionId, e);
        }
    }

    MessagePage readMultiEngineSegment(String cwd, String nativeId, String engine, String codexHome,
                                       Integer before, String cursor, int limit) {
        try {
            return switch (engine) {
                case "codex" -> {
                    Path rollout = findCodexRollout(nativeId, codexHome);
                    if (rollout == null) yield MessagePage.missing();
                    yield before == null ? codexTail.page(rollout, cursor, limit)
                            : codexHistory.page(rollout, null, before, limit);
                }
                case "claude" -> {
                    Path transcript = findTranscript(cwd, nativeId);
                    yield transcript == null ? MessagePage.missing() : paginate(parseAll(transcript), before, limit);
                }
                case "antigravity" -> antigravityHistory.exists(nativeId)
                        ? paginate(antigravityHistory.readMessages(nativeId), before, limit) : MessagePage.missing();
                default -> MessagePage.missing();
            };
        } catch (IOException failure) {
            throw new java.io.UncheckedIOException("读取原生会话段失败", failure);
        }
    }

    MessagePage paginate(List<ChatMessageView> all, Integer before, int limit) {
        int n = all.size();
        int end = (before == null) ? n : Math.max(0, Math.min(before, n));
        int start = Math.max(0, end - Math.max(1, limit));
        return new MessagePage(new ArrayList<>(all.subList(start, end)), start, false);
    }

    /** 定位 &lt;sid&gt;.jsonl：cwd 指定→匹配项目目录；cwd 空→跨所有目录按文件名找。 */
    private Path findTranscript(String cwd, String sid) {
        Path root = Path.of(System.getProperty("user.home"), ".claude", "projects");
        if (!Files.isDirectory(root) || sid == null || sid.isBlank()) {
            return null;
        }
        String target = (cwd == null || cwd.isBlank()) ? null : encode(cwd.trim());
        try (Stream<Path> dirs = Files.list(root)) {
            return dirs.filter(Files::isDirectory)
                    .filter(d -> !"_trash".equals(d.getFileName().toString()))
                    .filter(d -> target == null || matchesProject(d.getFileName().toString(), target))
                    .map(d -> d.resolve(sid + ".jsonl"))
                    .filter(Files::isRegularFile)
                    .findFirst()
                    .orElse(null);
        } catch (IOException e) {
            log.debug("[claude-chat] 定位 transcript 失败：{}", e.getMessage());
            return null;
        }
    }

    // ===== transcript 存在性判定（会话「记录已丢失」的唯一判定源） =====

    /**
     * 该会话的 transcript 是否还在磁盘上（Claude ~/.claude/projects，找不到再回退 Codex ~/.codex/sessions）。
     * sid 为空视为「新会话尚未产生记录」，返回 true，避免把刚建的空会话误标成丢失。
     */
    public boolean transcriptExists(String cwd, String sdkSessionId) {
        return transcriptExists(cwd, sdkSessionId, null);
    }

    public boolean transcriptExists(String cwd, String sdkSessionId, String codexHome) {
        if (sdkSessionId == null || sdkSessionId.isBlank()) {
            return true;
        }
        return findTranscript(cwd, sdkSessionId) != null
                || findCodexRollout(sdkSessionId, codexHome) != null
                || antigravityHistory.exists(sdkSessionId);
    }

    /**
     * 批量判定，供会话列表打标使用：整棵目录树只扫一次建 sid 索引，
     * 避免逐会话调 {@link #transcriptExists} 造成 N 次 Files.list / Files.walk。
     * sid 是全局唯一 UUID，故索引不区分项目目录。
     *
     * @return 入参中「有 sid 但磁盘上已找不到文件」的那些 sid
     */
    public Set<String> findMissingTranscripts(Collection<String> sdkSessionIds) {
        return findMissingTranscriptsByLocation(sdkSessionIds.stream()
                .map(sid -> new TranscriptLocation(sid, null))
                .toList());
    }

    public record TranscriptLocation(String sdkSessionId, String codexHome) {}

    /**
     * 按每条逻辑会话保存的 CODEX_HOME 批量判定 transcript 是否存在。
     * 每个不同的 sessions 目录最多遍历一次。
     */
    public Set<String> findMissingTranscriptsByLocation(Collection<TranscriptLocation> locations) {
        Set<String> pending = new LinkedHashSet<>();
        Map<String, String> codexHomeBySid = new LinkedHashMap<>();
        for (TranscriptLocation location : locations) {
            if (location == null) continue;
            String sid = location.sdkSessionId();
            if (sid != null && !sid.isBlank()) {
                String normalizedSid = sid.trim();
                pending.add(normalizedSid);
                codexHomeBySid.put(normalizedSid, normalizeCodexHome(location.codexHome()));
            }
        }
        if (pending.isEmpty()) {
            return Set.of();
        }
        pending.removeAll(resolveLocalTranscriptIds(pending));
        if (!pending.isEmpty()) {
            Map<String, Set<String>> idsByHome = new LinkedHashMap<>();
            for (String sid : pending) {
                idsByHome.computeIfAbsent(codexHomeBySid.get(sid), ignored -> new LinkedHashSet<>())
                        .add(sid);
            }
            for (Map.Entry<String, Set<String>> entry : idsByHome.entrySet()) {
                Set<String> found = resolveCodexSessionIds(entry.getKey(), entry.getValue());
                pending.removeIf(sid -> entry.getValue().contains(sid) && found.contains(sid));
            }
        }
        return pending;
    }

    private Set<String> resolveLocalTranscriptIds(Set<String> requiredSids) {
        long now = System.nanoTime();
        LocalTranscriptIndex current = this.localTranscriptIndex;
        if (current != null && now < current.expiresAtNanos()
                && allKnown(requiredSids, current.foundIds(), current.checkedMissingIds())) {
            return current.foundIds();
        }
        Set<String> found = new HashSet<>(scanClaudeSessionIds());
        found.addAll(antigravityHistory.scanConversationIds());
        Set<String> checkedMissing = new HashSet<>(
                current != null && now < current.expiresAtNanos() ? current.checkedMissingIds() : Set.of());
        for (String sid : requiredSids) {
            if (!found.contains(sid)) {
                checkedMissing.add(sid);
            }
        }
        LocalTranscriptIndex next = new LocalTranscriptIndex(
                now + TRANSCRIPT_INDEX_TTL_NANOS, Set.copyOf(found), Set.copyOf(checkedMissing));
        this.localTranscriptIndex = next;
        return next.foundIds();
    }

    private Set<String> resolveCodexSessionIds(String codexHome, Set<String> requiredSids) {
        Path root = codexSessionsRoot(codexHome);
        if (!Files.isDirectory(root)) {
            return Set.of();
        }
        return codexIndex(root, requiredSids).indexedIds();
    }

    private CodexRolloutIndex codexIndex(Path root, Collection<String> requiredSids) {
        long now = System.nanoTime();
        CodexRolloutIndex current = codexIndexByRoot.get(root);
        if (current != null && now < current.expiresAtNanos()
                && allKnown(requiredSids, current.indexedIds(), current.checkedMissingIds())) {
            return current;
        }
        List<Path> rolloutFiles = new ArrayList<>();
        Set<String> ids = new HashSet<>();
        try (Stream<Path> s = Files.walk(root)) {
            s.filter(Files::isRegularFile).forEach(p -> {
                String name = p.getFileName().toString();
                if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) return;
                rolloutFiles.add(p);
                String stem = stripExt(name);
                int dash = stem.lastIndexOf('-');
                // rollout-<ISO 时间戳>-<uuid>：uuid 自带 '-'，按 UUID 长度回切更稳
                if (stem.length() > 36 && stem.charAt(stem.length() - 37) == '-') {
                    ids.add(stem.substring(stem.length() - 36));
                } else if (dash > 0) {
                    ids.add(stem.substring(dash + 1));
                }
            });
        } catch (IOException e) {
            log.debug("[claude-chat] 扫描 Codex rollout 索引失败：{}", e.getMessage());
        }
        Set<String> checkedMissing = new HashSet<>(
                current != null && now < current.expiresAtNanos() ? current.checkedMissingIds() : Set.of());
        for (String sid : requiredSids) {
            if (sid == null || sid.isBlank()) continue;
            if (!ids.contains(sid)) {
                String suffix = "-" + sid + ".jsonl";
                boolean matchedBySuffix = rolloutFiles.stream()
                        .anyMatch(p -> p.getFileName().toString().endsWith(suffix));
                if (matchedBySuffix) {
                    ids.add(sid);
                } else {
                    checkedMissing.add(sid);
                }
            }
        }
        CodexRolloutIndex next = new CodexRolloutIndex(
                now + TRANSCRIPT_INDEX_TTL_NANOS,
                List.copyOf(rolloutFiles),
                Set.copyOf(ids),
                Set.copyOf(checkedMissing));
        codexIndexByRoot.put(root, next);
        return next;
    }

    private static boolean allKnown(Collection<String> required, Set<String> found, Set<String> checkedMissing) {
        for (String sid : required) {
            if (sid != null && !sid.isBlank() && !found.contains(sid) && !checkedMissing.contains(sid)) {
                return false;
            }
        }
        return true;
    }

    /** ~/.claude/projects 下所有 &lt;sid&gt;.jsonl 的 sid 集合（跳过 _trash）。 */
    private Set<String> scanClaudeSessionIds() {
        Path root = Path.of(System.getProperty("user.home"), ".claude", "projects");
        if (!Files.isDirectory(root)) {
            return Set.of();
        }
        Set<String> ids = new HashSet<>();
        try (Stream<Path> dirs = Files.list(root)) {
            dirs.filter(Files::isDirectory)
                .filter(d -> !"_trash".equals(d.getFileName().toString()))
                .forEach(d -> {
                    try (Stream<Path> files = Files.list(d)) {
                        files.filter(p -> p.getFileName().toString().endsWith(".jsonl"))
                             .forEach(p -> ids.add(stripExt(p.getFileName().toString())));
                    } catch (IOException ignore) {
                    }
                });
        } catch (IOException e) {
            log.debug("[claude-chat] 扫描 transcript 索引失败：{}", e.getMessage());
        }
        return ids;
    }

    // ===== Codex rollout 历史读取 =====

    /**
     * 定位 Codex rollout：~/.codex/sessions/&lt;年&gt;/&lt;月&gt;/&lt;日&gt;/rollout-&lt;ISO&gt;-&lt;threadId&gt;.jsonl。
     * 文件名尾部的 UUID 即 Codex thread/session id（= 我们存的 sdkSessionId）。
     */
    private Path findCodexRollout(String sdkSessionId, String codexHome) {
        if (sdkSessionId == null || sdkSessionId.isBlank()) {
            return null;
        }
        Path root = codexSessionsRoot(codexHome);
        if (!Files.isDirectory(root)) {
            return null;
        }
        String sid = sdkSessionId.trim();
        String suffix = "-" + sid + ".jsonl";
        CodexRolloutIndex index = codexIndex(root, List.of(sid));
        Path match = findRolloutInIndex(index, suffix);
        if (match != null && Files.isRegularFile(match)) {
            return match;
        }
        if (match != null) {
            codexIndexByRoot.remove(root);
            Path retried = findRolloutInIndex(codexIndex(root, List.of(sid)), suffix);
            return retried != null && Files.isRegularFile(retried) ? retried : null;
        }
        return null;
    }

    private static Path findRolloutInIndex(CodexRolloutIndex index, String suffix) {
        for (Path p : index.rolloutFiles()) {
            String name = p.getFileName().toString();
            if (name.startsWith("rollout-") && name.endsWith(suffix)) {
                return p;
            }
        }
        return null;
    }

    private record LocalTranscriptIndex(long expiresAtNanos, Set<String> foundIds, Set<String> checkedMissingIds) {}
    private record CodexRolloutIndex(long expiresAtNanos, List<Path> rolloutFiles,
                                     Set<String> indexedIds, Set<String> checkedMissingIds) {}

    private static Path codexSessionsRoot(String codexHome) {
        String normalized = normalizeCodexHome(codexHome);
        Path home = normalized == null
                ? Path.of(System.getProperty("user.home"), ".codex")
                : Path.of(normalized);
        return home.toAbsolutePath().normalize().resolve("sessions");
    }

    private static String normalizeCodexHome(String codexHome) {
        return codexHome == null || codexHome.isBlank() ? null : codexHome.trim();
    }

    /**
     * Codex 自动压缩后会把内部续接摘要与本轮真实输入合并成一条 user_message。
     * 只有完整命中首尾固定标记才剥离，避免误伤普通用户文本。
     */
    static String normalizeCodexUserMessage(String message) {
        if (message == null || message.isBlank()) {
            return "";
        }
        String candidate = message.stripLeading();
        if (!candidate.startsWith(CODEX_CONTINUATION_PREFIX)) {
            return message;
        }
        int end = candidate.indexOf(CODEX_CONTINUATION_END, CODEX_CONTINUATION_PREFIX.length());
        if (end < 0) {
            return message;
        }
        return candidate.substring(end + CODEX_CONTINUATION_END.length()).stripLeading();
    }

    /** 删除历史会话：把 transcript 移到 ~/.claude/projects/_trash/&lt;来源目录&gt;/，可手动恢复；同时清别名。 */
    public void moveToTrash(String cwd, String sdkSessionId) {
        Path src = findTranscript(cwd, sdkSessionId);
        if (src != null) {
            try {
                String dirName = src.getParent().getFileName().toString();
                Path trashDir = Path.of(System.getProperty("user.home"), ".claude", "projects", "_trash", dirName);
                Files.createDirectories(trashDir);
                Path dst = trashDir.resolve(sdkSessionId + ".jsonl");
                if (Files.exists(dst)) {
                    dst = trashDir.resolve(sdkSessionId + "-" + System.currentTimeMillis() + ".jsonl");
                }
                Files.move(src, dst);
                this.localTranscriptIndex = null;
                log.info("[claude-chat] 历史会话移入回收：{} -> {}", src, dst);
            } catch (IOException e) {
                log.warn("[claude-chat] 移入回收失败 {}：{}", sdkSessionId, e.getMessage());
            }
        }
        aliasRepo.delete(sdkSessionId);
    }

    /**
     * 顺序解析整份 transcript 为有序消息项；tool_result 按 tool_use_id 回填到 tool 项。
     * 同时按「真实用户消息=一轮」聚合该轮 assistant 的 message.usage（token），并用首/末时间戳推导耗时，
     * 在轮边界落成合成 result 项——让历史也能显示每轮 token 消耗 + 耗时（刷新后仍在，数据源自 transcript）。
     */
    private List<ChatMessageView> parseAll(Path jsonl) throws IOException {
        List<ChatMessageView> out = new ArrayList<>();
        Map<String, Integer> toolIdx = new LinkedHashMap<>(); // tool_use_id -> out 下标
        HistoryTurnAccumulator acc = new HistoryTurnAccumulator();
        try (BufferedReader r = Files.newBufferedReader(jsonl, StandardCharsets.UTF_8)) {
            String line;
            while ((line = r.readLine()) != null) {
                if (line.isBlank()) continue;
                JsonNode node;
                try {
                    node = mapper.readTree(line);
                } catch (Exception ignore) {
                    continue; // 非法行跳过
                }
                String type = node.path("type").asText("");
                JsonNode content = node.path("message").path("content");
                Long ts = parseTs(node);
                switch (type) {
                    case "user" -> {
                        // 内部标注行（isMeta / origin.kind，见 isInternalMetaLine 说明）不是真人打字，
                        // 也不是 tool_result（tool_result 走下面 array 分支）。不过滤的话 isUserText()/
                        // appendUser() 会把它当成一条真实用户消息，误判成新一轮边界、还渲染成蓝色
                        // 「我发的」气泡。
                        if (!isInternalMetaLine(node)) {
                            // 真实用户消息（含 text）= 新一轮开始：先把上一轮用量落成 result 项
                            if (isUserText(content)) {
                                flushTurn(out, acc);
                                acc.reset(ts);
                            }
                            String uuid = node.path("uuid").asText("");
                            appendUser(out, toolIdx, content, ts, uuid.isBlank() ? null : "claude:" + uuid);
                        }
                    }
                    case "assistant" -> {
                        acc.accumulate(node.path("message").path("usage"), ts);
                        appendAssistant(out, toolIdx, content, node.path("uuid").asText(null), ts);
                    }
                    case "result" -> out.add(ChatMessageView.result(
                            "h" + out.size(), node.path("subtype").asText("end_turn"), ts, null, null));
                    default -> { /* system/meta 等跳过 */ }
                }
            }
        }
        flushTurn(out, acc); // 末轮
        return out;
    }

    /**
     * 按会话 id 统计整会话累计用量：读 transcript，把所有 assistant 的 message.usage 求和，
     * 按真实用户消息边界数有输出的轮次。不依赖前端分页/加载量，给整会话准确总和。
     */
    /** 跨多段 transcript 求和：多 agent 会话每个引擎一段，逐段累加得整会话总和。 */
    public SessionUsageView usageTotal(String cwd, List<String> sdkSessionIds) {
        return usageTotal(cwd, sdkSessionIds, null);
    }

    public SessionUsageView usageTotal(String cwd, List<String> sdkSessionIds, String codexHome) {
        long input = 0, output = 0, cacheRead = 0, cacheCreate = 0;
        long modelDurationMs = 0, toolDurationMs = 0, weightedTtftMs = 0;
        int turns = 0, steps = 0, ttftSamples = 0;
        for (String sid : sdkSessionIds) {
            if (sid == null || sid.isBlank()) continue;
            SessionUsageView one = usageTotal(cwd, sid, codexHome);
            input += one.inputTokens();
            output += one.outputTokens();
            cacheRead += one.cacheReadTokens();
            cacheCreate += one.cacheCreateTokens();
            turns += one.turns();
            steps += one.steps();
            modelDurationMs += one.modelDurationMs();
            toolDurationMs += one.toolDurationMs();
            if (one.averageTtftMs() != null && one.ttftSamples() > 0) {
                weightedTtftMs += one.averageTtftMs() * one.ttftSamples();
                ttftSamples += one.ttftSamples();
            }
        }
        Long averageTtftMs = ttftSamples > 0 ? weightedTtftMs / ttftSamples : null;
        Double outputRate = modelDurationMs > 0 ? output * 1000.0 / modelDurationMs : null;
        return new SessionUsageView(input, output, cacheRead, cacheCreate, input + output + cacheRead + cacheCreate,
                turns, steps, modelDurationMs, toolDurationMs, averageTtftMs, ttftSamples, outputRate);
    }

    public SessionUsageView usageTotal(String cwd, String sdkSessionId) {
        return usageTotal(cwd, sdkSessionId, null);
    }

    public SessionUsageView usageTotal(String cwd, String sdkSessionId, String codexHome) {
        Path jsonl = findTranscript(cwd, sdkSessionId);
        if (jsonl == null || !Files.isReadable(jsonl)) {
            Path rollout = findCodexRollout(sdkSessionId, codexHome);
            if (rollout == null) return SessionUsageView.empty();
            try {
                return codexHistory.usage(rollout);
            } catch (IOException e) {
                throw new java.io.UncheckedIOException("读取 Codex 会话用量失败: " + sdkSessionId, e);
            }
        }
        try {
            return summarizeMessages(parseAll(jsonl));
        } catch (IOException e) {
            log.debug("[claude-chat] 统计会话汇总失败 {}: {}", sdkSessionId, e.getMessage());
            return SessionUsageView.empty();
        }
    }

    /** 从标准历史消息项汇总整段会话指标，避免 Claude 与 Codex 维护两套统计口径。 */
    private SessionUsageView summarizeMessages(List<ChatMessageView> messages) {
        HistoryUsageAccumulator usage = new HistoryUsageAccumulator();
        messages.forEach(usage::add);
        return usage.snapshot(null);
    }

    /**
     * 这条 type=user 的行是不是 Claude Code 自己注入的内部标注（不是真人打字）。已知两种标记，
     * 真实用户消息两者都不带（实测校验过）：
     *   1. isMeta=true —— 图片工具读取的尺寸换算说明「[Image: original ... Multiply
     *      coordinates by ...]」、resume 续接标记「Continue from where you left off.」、
     *      skill 加载注入的 base directory 提示等。
     *   2. origin.kind 非空 —— 目前实测到的取值是 "task-notification"（后台任务完成/超时通知，
     *      形如 &lt;task-notification&gt;...&lt;/task-notification&gt; 的 XML 文本），起 kind 就是
     *      Claude Code 自己用来标记"这条 user 角色行是系统合成注入的，不是人打的"这层含义，
     *      不局限于这一个值，未来出现新的 kind 也一并当内部标注处理。
     * 不过滤的话 isUserText()/appendUser() 会把这类合成文本当成真实用户消息，误判成新一轮边界、
     * 还渲染成蓝色"我发的"气泡。
     */
    private boolean isInternalMetaLine(JsonNode node) {
        if (node.path("isMeta").asBoolean(false)) return true;
        return !node.path("origin").path("kind").asText("").isBlank();
    }

    /** content 是否含真实用户文本（区别于 tool_result——后者是 user 类型但属同轮，不另起一轮）。 */
    private boolean isUserText(JsonNode content) {
        if (content.isTextual()) return !content.asText().isBlank();
        if (content.isArray()) {
            for (JsonNode b : content) {
                if ("text".equals(b.path("type").asText(""))) return true;
            }
        }
        return false;
    }

    /** 把累计的一轮用量落成合成 result 项（token 聚合 + 时间戳推导耗时）；无 assistant 输出则跳过。 */
    private void flushTurn(List<ChatMessageView> out, HistoryTurnAccumulator acc) {
        ChatMessageView result = acc.result("h" + out.size());
        if (result != null) {
            out.add(result);
            acc.hasOutput = false;
        }
    }

    private void appendUser(List<ChatMessageView> out, Map<String, Integer> toolIdx, JsonNode content, Long ts,
                            String nativeKey) {
        if (content.isTextual()) {
            String t = content.asText();
            if (!t.isBlank()) out.add(ChatMessageView.user("h" + out.size(), t, ts).withNativeUserKey(nativeKey));
            return;
        }
        if (!content.isArray()) return;
        for (JsonNode b : content) {
            String bt = b.path("type").asText("");
            if ("text".equals(bt)) {
                String t = b.path("text").asText("");
                if (!t.isBlank()) out.add(ChatMessageView.user("h" + out.size(), t, ts).withNativeUserKey(nativeKey));
            } else if ("tool_result".equals(bt)) {
                String useId = b.path("tool_use_id").asText("");
                String outText = stringifyToolContent(b.path("content"));
                boolean err = b.path("is_error").asBoolean(false);
                Integer idx = toolIdx.get(useId);
                if (idx != null) {
                    ChatMessageView prev = out.get(idx);
                    out.set(idx, ChatMessageView.tool(prev.id(), prev.toolName(), prev.input(), outText, err,
                            prev.ts(), elapsedBetween(prev.ts(), ts)));
                } else {
                    out.add(ChatMessageView.tool("h" + out.size(), "", null, outText, err, ts));
                }
            }
        }
    }

    private void appendAssistant(List<ChatMessageView> out, Map<String, Integer> toolIdx,
                                 JsonNode content, String forkAnchor, Long ts) {
        if (content.isTextual()) {
            String t = content.asText();
            if (!t.isBlank()) out.add(ChatMessageView.assistant("h" + out.size(), t, forkAnchor, ts));
            return;
        }
        if (!content.isArray()) return;
        for (JsonNode b : content) {
            String bt = b.path("type").asText("");
            if ("text".equals(bt)) {
                String t = b.path("text").asText("");
                if (!t.isBlank()) out.add(ChatMessageView.assistant("h" + out.size(), t, forkAnchor, ts));
            } else if ("tool_use".equals(bt)) {
                String useId = b.path("id").asText("");
                Object input = b.has("input") ? mapper.convertValue(b.get("input"), Object.class) : null;
                toolIdx.put(useId, out.size());
                out.add(ChatMessageView.tool("h" + out.size(), b.path("name").asText(""), input, null, null, ts));
            }
        }
    }

    /** 解析行级 timestamp（ISO-8601）为 epoch ms；缺失/非法返回 null。 */
    private Long parseTs(JsonNode node) {
        JsonNode t = node.path("timestamp");
        if (!t.isTextual()) return null;
        try {
            return java.time.Instant.parse(t.asText()).toEpochMilli();
        } catch (Exception e) {
            return null;
        }
    }

    /** 调用开始到结果写入的耗时；任一时间缺失或时序异常时不伪造。 */
    private static Long elapsedBetween(Long startedAt, Long completedAt) {
        if (startedAt == null || completedAt == null || completedAt < startedAt) return null;
        return completedAt - startedAt;
    }

    /** tool_result 的 content（string 或 block 数组）压成纯文本。 */
    private String stringifyToolContent(JsonNode content) {
        if (content == null || content.isNull()) return "";
        if (content.isTextual()) return content.asText();
        if (content.isArray()) {
            StringBuilder sb = new StringBuilder();
            for (JsonNode b : content) {
                if (sb.length() > 0) sb.append('\n');
                sb.append(b.isTextual() ? b.asText() : b.path("text").asText(""));
            }
            return sb.toString();
        }
        return content.toString();
    }
}
