package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.config.FeishuLibraryPermissions;
import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.common.forge.exception.ForbiddenException;
import com.exceptioncoder.toolbox.common.forge.service.ForgeGuardService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

@Service
public class FeishuDocumentLibrary {
    private static final String API = "https://open.feishu.cn/open-apis/";
    private static final int MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;
    private static final int MAX_IMAGE_BYTES = 8 * 1024 * 1024;
    private static final Set<String> IMAGE_TYPES = Set.of("image/png", "image/jpeg", "image/gif", "image/webp");
    private static final Pattern DOCX_URL = Pattern.compile("https://[a-zA-Z0-9.-]+\\.feishu\\.cn/docx/([A-Za-z0-9_-]{1,128})");
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper json;
    private final Optional<ForgeGuardService> guard;
    private final String profile;
    private final String preflight;
    private final String localRoot;
    private final List<Entry> cloudRoots;
    private final FeishuLibraryReference references = new FeishuLibraryReference();

    public FeishuDocumentLibrary(ObjectMapper json,
            Optional<ForgeGuardService> guard,
            @Value("${toolbox.feishu.library.connection-profile:}") String profile,
            @Value("${toolbox.feishu.library.preflight-script:}") String preflight,
            @Value("${toolbox.feishu.library.local-root:}") String localRoot,
            @Value("${toolbox.feishu.library.technical-folders:}") String technicalFolders,
            @Value("${toolbox.feishu.library.technical-documents:}") String technicalDocuments) {
        this.json = json;
        this.guard = guard;
        this.profile = profile;
        this.preflight = preflight;
        this.localRoot = localRoot;
        List<Entry> roots = new ArrayList<>();
        addConfiguredEntries(roots, technicalDocuments, false);
        addConfiguredEntries(roots, technicalFolders, true);
        this.cloudRoots = List.copyOf(roots);
    }

    public record Entry(String id, String name, boolean directory, String url) {}
    public record Page(List<Entry> entries, String nextPage) {}
    public record Document(String markdown, boolean omittedBlocks, String localPath) {}
    public record Image(byte[] bytes, String mediaType) {}

    private void addConfiguredEntries(List<Entry> roots, String configuration, boolean directory) {
        String expected = directory ? "文件夹标识=显示名" : "飞书文档原文 URL=显示名";
        for (String entry : configuration.split(";")) {
            if (entry.isBlank()) {
                continue;
            }
            String[] fields = entry.split("=", 2);
            if (fields.length != 2 || fields[1].isBlank()) {
                throw new IllegalArgumentException("飞书技术文档入口配置应为 " + expected);
            }
            String location = fields[0].strip();
            var document = DOCX_URL.matcher(location);
            if (directory ? !location.matches("[A-Za-z0-9_-]{1,128}") : !document.matches()) {
                throw new IllegalArgumentException("飞书技术文档入口配置应为 " + expected);
            }
            String reference = directory ? references.issue("folder", location) : references.issue("docx", document.group(1));
            roots.add(new Entry(reference, fields[1].strip(), directory, directory ? null : location));
        }
    }

    public boolean available() {
        AuthPrincipal principal = AuthContext.current().orElse(null);
        if (principal == null || guard.isEmpty()) {
            return false;
        }
        try {
            guard.get().authorize(principal, FeishuLibraryPermissions.VIEW);
            return true;
        } catch (ForbiddenException e) {
            return false;
        }
    }

    public Page list(String source, String parent, String cursor) throws IOException, InterruptedException {
        requireViewPermission();
        if ("local".equals(source)) {
            try (var paths = Files.list(localPath(parent))) {
                Path root = Path.of(localRoot).toRealPath();
                return new Page(paths.filter(path -> !Files.isSymbolicLink(path))
                        .filter(path -> Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)
                                || Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) && markdownFile(path))
                        .map(path -> new Entry(root.relativize(path).toString(), path.getFileName().toString(),
                                Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS), null))
                        .sorted(Comparator.comparing(Entry::directory).reversed().thenComparing(Entry::name))
                        .limit(2000)
                        .toList(), null);
            }
        }
        requireCloud(source);
        if (parent.isEmpty()) {
            return new Page(cloudRoots, null);
        }
        String folder = "&folder_token=" + references.resolve("folder", parent);
        JsonNode data = read("drive/v1/files?page_size=100" + folder + pageQuery(cursor), accessToken());
        List<Entry> entries = new ArrayList<>();
        for (JsonNode file : data.path("files")) {
            String type = file.path("type").asText();
            String name = file.path("name").asText();
            if (("folder".equals(type) || "docx".equals(type)) && !meetingRecord(name)) {
                entries.add(new Entry(references.issue(type, identifier(file.path("token").asText())), name,
                        "folder".equals(type), file.path("url").asText(null)));
            }
        }
        entries.sort(Comparator.comparing(Entry::directory).reversed().thenComparing(Entry::name));
        return new Page(entries, nextPage(data));
    }

    public Document document(String source, String id) throws IOException, InterruptedException {
        requireViewPermission();
        if ("local".equals(source)) {
            Path file = localPath(id);
            if (!markdownFile(file) || !Files.isRegularFile(file)) {
                throw new ResponseStatusException(HttpStatus.NOT_FOUND, "阅读稿不存在");
            }
            try (var input = Files.newInputStream(file)) {
                byte[] bytes = input.readNBytes(MAX_MARKDOWN_BYTES + 1);
                if (bytes.length > MAX_MARKDOWN_BYTES) {
                    throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "阅读稿超过预览大小");
                }
                return new Document(new String(bytes, StandardCharsets.UTF_8), false, file.toString());
            }
        }
        requireCloud(source);
        String documentToken = references.resolve("docx", id);
        String route = "docx/v1/documents/" + documentToken + "/blocks?page_size=100";
        String token = accessToken();
        String cursor = null;
        StringBuilder markdown = new StringBuilder();
        boolean omitted = false;
        for (int page = 0; page < 20; page++) {
            JsonNode data = read(route + pageQuery(cursor), token);
            for (JsonNode block : data.path("items")) {
                String imageToken = block.path("image").path("token").asText();
                if (block.path("block_type").asInt() == 27 && imageToken.matches("[A-Za-z0-9_-]{1,128}")) {
                    markdown.append("![飞书图片](#feishu-image-")
                            .append(references.issue("image:" + documentToken, imageToken)).append(")\n\n");
                } else {
                    omitted |= !appendBlock(markdown, block);
                }
            }
            cursor = nextPage(data);
            if (cursor == null) {
                return new Document(markdown.toString(), omitted, null);
            }
        }
        return new Document(markdown.toString(), true, null);
    }

    static boolean meetingRecord(String name) {
        String title = name.strip();
        return title.startsWith("文字记录：") || title.startsWith("文字记录:") || title.equals("文字记录")
                || title.contains("会议纪要") || title.contains("智能纪要") || title.contains("会议转写");
    }

    public Image image(String source, String id, String asset) throws IOException, InterruptedException {
        requireViewPermission();
        if ("local".equals(source)) {
            Path doc = localPath(id);
            if (!markdownFile(doc) || !Files.isRegularFile(doc)) {
                throw new ResponseStatusException(HttpStatus.NOT_FOUND, "阅读稿不存在");
            }
            Path root = Path.of(localRoot).toRealPath();
            Path file = localPath(root.relativize(doc.getParent()).resolve(asset).toString());
            String name = file.getFileName().toString().toLowerCase(Locale.ROOT);
            String type = name.endsWith(".png") ? "image/png"
                    : name.endsWith(".jpg") || name.endsWith(".jpeg") ? "image/jpeg"
                    : name.endsWith(".gif") ? "image/gif"
                    : name.endsWith(".webp") ? "image/webp" : "";
            try (var input = Files.newInputStream(file)) {
                return readImage(type, input);
            }
        }
        requireCloud(source);
        String documentToken = references.resolve("docx", id);
        String assetToken = references.resolve("image:" + documentToken, asset);
        var response = client.send(request("drive/v1/medias/" + assetToken + "/download", accessToken()),
                HttpResponse.BodyHandlers.ofInputStream());
        try (var input = response.body()) {
            if (response.statusCode() != 200) {
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "飞书图片读取失败");
            }
            return readImage(response.headers().firstValue("Content-Type").orElse(""), input);
        }
    }

    private static Image readImage(String type, java.io.InputStream input) throws IOException {
        if (!IMAGE_TYPES.contains(type)) {
            throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "图片格式不支持");
        }
        byte[] bytes = input.readNBytes(MAX_IMAGE_BYTES + 1);
        if (bytes.length > MAX_IMAGE_BYTES) {
            throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "图片超过预览大小");
        }
        return new Image(bytes, type);
    }

    static boolean appendBlock(StringBuilder result, JsonNode block) {
        int type = block.path("block_type").asInt();
        if (type == 1) {
            return true;
        }
        String name = switch (type) {
            case 2 -> "text";
            case 3, 4, 5, 6, 7, 8, 9, 10, 11 -> "heading" + (type - 2);
            case 12 -> "bullet";
            case 13 -> "ordered";
            case 14 -> "code";
            case 15 -> "quote";
            default -> "";
        };
        if (name.isEmpty()) {
            if (type == 27) {
                result.append("（图片请在飞书原文查看）\n\n");
            }
            return false;
        }
        boolean complete = true;
        StringBuilder line = new StringBuilder();
        for (JsonNode element : block.path(name).path("elements")) {
            JsonNode run = element.path("text_run");
            if (run.isMissingNode()) {
                complete = false;
                continue;
            }
            String raw = run.path("content").asText();
            String text = type == 14 ? raw : raw.replaceAll("([\\\\`*_{}\\[\\]<>#+.!|~$])", "\\\\$1");
            String url = documentLink(run.path("text_element_style").path("link").path("url").asText());
            if (type != 14 && url.matches("https?://[^\\s<>]+")) {
                text = "[" + text + "](<" + url + ">)";
            }
            line.append(text);
        }
        if (type == 14) {
            line.toString().lines().forEach(codeLine -> result.append("    ").append(codeLine).append('\n'));
            result.append('\n');
        } else {
            String prefix = switch (type) {
                case 3, 4, 5, 6, 7, 8, 9, 10, 11 -> "#".repeat(Math.min(6, type - 2)) + " ";
                case 12 -> "- ";
                case 13 -> "1. ";
                case 15 -> "> ";
                default -> "";
            };
            result.append(prefix).append(line).append("\n\n");
        }
        return complete;
    }

    private static String documentLink(String url) {
        if (!url.regionMatches(true, 0, "https%3a", 0, 8)
                && !url.regionMatches(true, 0, "http%3a", 0, 7)) {
            return url;
        }
        try {
            return URLDecoder.decode(url.replace("+", "%2B"), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return "";
        }
    }

    private synchronized String accessToken() throws IOException, InterruptedException {
        if (profile.isBlank()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "飞书助手尚未配置");
        }
        JsonNode configuration = json.readTree(Files.readString(Path.of(profile)));
        JsonNode token = decrypt(configuration);
        if (token.path("expires_at").asLong() <= System.currentTimeMillis() + 60_000 && !preflight.isBlank()) {
            runAdapter(List.of("node", preflight, "--profile", profile));
            token = decrypt(configuration);
        }
        String value = token.path("access_token").asText();
        if (value.isBlank() || token.path("expires_at").asLong() <= System.currentTimeMillis()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "飞书助手授权已过期，请重新授权后重试");
        }
        return value;
    }

    private JsonNode decrypt(JsonNode configuration) throws IOException, InterruptedException {
        return json.readTree(runAdapter(List.of("pwsh", "-NoProfile", "-NonInteractive", "-File",
                configuration.path("decryptScript").asText(), configuration.path("tokenFile").asText())));
    }

    private static byte[] runAdapter(List<String> command) throws IOException, InterruptedException {
        Process process = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD).start();
        var output = new FutureTask<>(() -> {
            try (var stream = process.getInputStream()) {
                return stream.readNBytes(16_384);
            }
        });
        Thread.startVirtualThread(output);
        try {
            process.getOutputStream().close();
            if (!process.waitFor(40, TimeUnit.SECONDS) || process.exitValue() != 0) {
                throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "飞书助手连接失败，请检查授权");
            }
            return output.get(1, TimeUnit.SECONDS);
        } catch (ExecutionException | TimeoutException e) {
            throw new IOException("飞书助手返回结果不可用", e);
        } finally {
            process.destroyForcibly();
            output.cancel(true);
        }
    }

    private JsonNode read(String route, String token) throws IOException, InterruptedException {
        HttpResponse<String> response = client.send(request(route, token), HttpResponse.BodyHandlers.ofString());
        JsonNode body = json.readTree(response.body());
        if (response.statusCode() != 200 || body.path("code").asInt(-1) != 0) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "飞书读取失败，请核对文档权限或重试");
        }
        return body.path("data");
    }

    private static HttpRequest request(String route, String token) {
        return HttpRequest.newBuilder(URI.create(API + route)).timeout(Duration.ofSeconds(15))
                .header("Authorization", "Bearer " + token).GET().build();
    }

    private Path localPath(String path) throws IOException {
        if (localRoot.isBlank()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "本地阅读稿目录尚未配置");
        }
        Path root = Path.of(localRoot).toRealPath();
        Path candidate = root.resolve(path).normalize();
        if (!candidate.startsWith(root) || !Files.exists(candidate)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "阅读稿路径不存在");
        }
        Path resolved = candidate.toRealPath();
        if (!resolved.startsWith(root)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "阅读稿路径不存在");
        }
        return resolved;
    }

    private static boolean markdownFile(Path path) {
        return path.getFileName().toString().toLowerCase(java.util.Locale.ROOT).endsWith(".md");
    }

    private void requireViewPermission() {
        if (!available()) {
            throw ForbiddenException.missingPermission(FeishuLibraryPermissions.VIEW);
        }
    }

    private static void requireCloud(String source) {
        if (!"cloud".equals(source)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "无效的文档来源");
        }
    }

    private static String identifier(String value) {
        if (!value.matches("[A-Za-z0-9_-]{1,128}")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "无效的飞书文档标识");
        }
        return value;
    }

    private static String pageQuery(String cursor) {
        return cursor == null || cursor.isBlank() ? "" : "&page_token=" + URLEncoder.encode(cursor, StandardCharsets.UTF_8);
    }

    private static String nextPage(JsonNode data) {
        return data.path("has_more").asBoolean() ? data.path("page_token").asText(null) : null;
    }
}
