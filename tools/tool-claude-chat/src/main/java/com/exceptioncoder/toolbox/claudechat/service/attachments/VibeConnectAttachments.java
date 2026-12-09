package com.exceptioncoder.toolbox.claudechat.service.attachments;

import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/** Parses request-owned attachments without creating files or using their names as paths. */
public final class VibeConnectAttachments {
    private static final Set<String> TEXT_EXTENSIONS = Set.of("txt", "md", "csv", "tsv", "json", "xml", "log",
            "sql", "yaml", "yml", "html", "htm", "css", "js", "jsx", "ts", "tsx", "java", "py", "go", "kt",
            "sh", "ps1", "properties", "toml", "ini");
    private static final int MAX_TOTAL_BYTES = 3 * 1024 * 1024;
    private static final int MAX_TEXT_CHARS = 16_000;

    private VibeConnectAttachments() {}

    public static Inputs parse(List<Upload> uploads, boolean acceptsImages) {
        if (uploads == null || uploads.isEmpty()) {
            return new Inputs(List.of(), List.of());
        }
        if (uploads.size() > 4) {
            throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "每轮最多提交 4 个附件");
        }
        List<Document> documents = new ArrayList<>();
        List<ImageInput> images = new ArrayList<>();
        long totalBytes = 0;
        int totalChars = 0;
        for (Upload upload : uploads) {
            if (upload == null || upload.name() == null || upload.data() == null || upload.data().length == 0
                    || !upload.name().matches("[^\\p{Cc}/\\\\:]{1,128}")) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "附件必须包含文件名和 Base64 数据");
            }
            byte[] data = upload.data();
            totalBytes += data.length;
            if (totalBytes > MAX_TOTAL_BYTES) {
                throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "每轮附件合计最多 3 MiB");
            }
            String name = upload.name();
            String extension = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
            String imageType = switch (extension) {
                case "png" -> "image/png";
                case "jpg", "jpeg" -> "image/jpeg";
                default -> null;
            };
            if (imageType != null) {
                if (!acceptsImages) {
                    throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "所选引擎当前未开放图片输入");
                }
                if (!validImage(data, imageType)) {
                    throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "图片格式与文件内容不一致");
                }
                images.add(new ImageInput(Base64.getEncoder().encodeToString(data), imageType));
                continue;
            }
            if (!TEXT_EXTENSIONS.contains(extension)) {
                throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "附件格式尚未支持");
            }
            String text = decodeText(data);
            totalChars += text.length();
            if (totalChars > MAX_TEXT_CHARS) {
                throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "每轮文件内容合计最多 16000 字符");
            }
            documents.add(new Document(name, text));
        }
        return new Inputs(List.copyOf(documents), List.copyOf(images));
    }

    private static String decodeText(byte[] data) {
        try {
            String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(data)).toString();
            if (text.isBlank() || text.codePoints().anyMatch(ch -> Character.isISOControl(ch)
                    && ch != '\n' && ch != '\r' && ch != '\t')) {
                throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "附件必须是非空 UTF-8 文本");
            }
            return text;
        } catch (CharacterCodingException e) {
            throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "附件必须使用 UTF-8 编码");
        }
    }

    private static boolean validImage(byte[] data, String mediaType) {
        if ("image/png".equals(mediaType)) {
            return data.length >= 33 && ByteBuffer.wrap(data).getLong() == 0x89504e470d0a1a0aL
                    && ByteBuffer.wrap(data, 12, 4).getInt() == 0x49484452;
        }
        return data.length >= 8 && (data[0] & 0xff) == 0xff && (data[1] & 0xff) == 0xd8
                && (data[2] & 0xff) == 0xff && (data[data.length - 2] & 0xff) == 0xff
                && (data[data.length - 1] & 0xff) == 0xd9;
    }

    public record Upload(String name, byte[] data) {}

    public record Document(String name, String text) {}

    public record Inputs(List<Document> documents, List<ImageInput> images) {}
}
