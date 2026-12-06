package com.exceptioncoder.toolbox.claudechat.service.changes;

import com.fasterxml.jackson.annotation.JsonProperty;

import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/** 平台轮次身份下的 Git 观察记录；不宣称共享工作区修改的作者归属。 */
public record TurnChangeRecord(String turnId, long startedAt, Long endedAt, String stopReason,
                               String state, List<RepositoryChange> repositories, List<String> warnings,
                               StructureReview structureReview) {
    private static final Set<String> MANIFESTS = Set.of("pom.xml", "build.gradle", "build.gradle.kts",
            "settings.gradle", "settings.gradle.kts", "package.json", "package-lock.json", "pnpm-lock.yaml",
            "yarn.lock", "go.mod", "go.sum", "cargo.toml", "cargo.lock", "pyproject.toml", "requirements.txt");
    private static final Pattern CONFIG_FILE = Pattern.compile("(?:\\.config\\.[^.]+|\\.(?:ya?ml|toml|properties|conf|ini))$");
    private static final Pattern CODE_FILE = Pattern.compile("\\.(?:java|kt|scala|cs|go|rs|py|ts|tsx|js|jsx|vue|svelte|rb|php|swift|c|cpp|h|hpp)$");

    public TurnChangeRecord(String turnId, long startedAt, Long endedAt, String stopReason,
                            String state, List<RepositoryChange> repositories, List<String> warnings) {
        this(turnId, startedAt, endedAt, stopReason, state, repositories, warnings, null);
    }

    /** Git 只能揭示候选结构变化，实际职责、复用与架构结论由人核对。 */
    @JsonProperty(access = JsonProperty.Access.READ_ONLY)
    public String structureReviewStatus() {
        if (structureReview != null) return "REVIEWED";
        if ("RUNNING".equals(state)) return "RUNNING";
        if (!"COMPLETE".equals(state)) return "EVIDENCE_INCOMPLETE";
        long changedRepositories = repositories.stream().filter(repo -> repo.files().stream().anyMatch(FileChange::observed)).count();
        if (changedRepositories > 1 || repositories.stream().anyMatch(RepositoryChange::hasStructuralChanges)) {
            return "PENDING";
        }
        return "NOT_REQUIRED";
    }

    public record StructureReview(Long reviewerId, long reviewedAt) { }

    /** 不保存文件正文，只有路径、状态及基线指纹。 */
    public record RepositoryChange(String selection, String label, String root, String beforeHead, String afterHead,
                                    Map<String, FileStamp> baseline, List<FileChange> files) {
        boolean hasStructuralChanges() {
            if (files.stream().filter(FileChange::observed).anyMatch(FileChange::structural)) return true;
            return files.stream().filter(FileChange::observed).map(FileChange::path)
                    .filter(path -> path.startsWith("src/") || path.contains("/src/"))
                    .map(path -> path.startsWith("src/") ? "" : path.substring(0, path.indexOf("/src/")))
                    .distinct().limit(2).count() > 1;
        }
    }
    /** 基线文件内容摘要；大文件或链接未采集时不伪造摘要。 */
    public record FileStamp(String digest, String status, String originalPath) { }
    /** 一条观察到的文件变化；来源为工作区或提交区间。 */
    public record FileChange(String path, String originalPath, String status, String source) {
        boolean observed() {
            return !"COMMIT_PREEXISTING".equals(source);
        }

        boolean structural() {
            return structuralAsset(assetKind());
        }

        @JsonProperty(access = JsonProperty.Access.READ_ONLY)
        public String assetKind() {
            String current = classify(path);
            return "OTHER".equals(current) && originalPath != null ? classify(originalPath) : current;
        }

        private boolean structuralAsset(String kind) {
            return "CODE".equals(kind) ? !"M".equals(status) : !"OTHER".equals(kind);
        }

        private String classify(String value) {
            String name = value.substring(value.lastIndexOf('/') + 1).toLowerCase(Locale.ROOT);
            if (MANIFESTS.contains(name)) return "DEPENDENCY";
            if (name.endsWith(".sql")) return "SQL";
            if (CONFIG_FILE.matcher(name).find()) return "CONFIG";
            if (CODE_FILE.matcher(name).find()) return "CODE";
            return "OTHER";
        }
    }
}
