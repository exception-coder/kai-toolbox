package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.service.FeishuDocumentLibrary;
import com.exceptioncoder.toolbox.common.auth.annotation.RequireAuth;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;

@RestController
@RequireAuth
@RequestMapping("/api/claude-chat/feishu-library")
public class FeishuDocumentLibraryController {
    private final FeishuDocumentLibrary library;

    public FeishuDocumentLibraryController(FeishuDocumentLibrary library) {
        this.library = library;
    }

    @GetMapping("/available")
    public ResponseEntity<Boolean> available() {
        return privateResponse(library.available());
    }

    @GetMapping("/entries")
    public ResponseEntity<FeishuDocumentLibrary.Page> entries(
            @RequestParam String source, @RequestParam(defaultValue = "") String parent,
            @RequestParam(required = false) String cursor) {
        return read(() -> library.list(source, parent, cursor));
    }

    @GetMapping("/document")
    public ResponseEntity<FeishuDocumentLibrary.Document> document(@RequestParam String source, @RequestParam String id) {
        return read(() -> library.document(source, id));
    }

    @GetMapping("/image")
    public ResponseEntity<byte[]> image(@RequestParam String source, @RequestParam String id, @RequestParam String asset) {
        return withReadErrors(() -> {
            var image = library.image(source, id, asset);
            return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                    .header("X-Content-Type-Options", "nosniff")
                    .contentType(MediaType.parseMediaType(image.mediaType())).body(image.bytes());
        });
    }

    private static <T> ResponseEntity<T> read(LibraryRead<T> operation) {
        return withReadErrors(() -> privateResponse(operation.read()));
    }

    private static <T> T withReadErrors(LibraryRead<T> operation) {
        try {
            return operation.read();
        } catch (IOException e) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "无法读取文档来源，请检查配置或重试");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "读取已中断，请重试");
        }
    }

    private static <T> ResponseEntity<T> privateResponse(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }

    @FunctionalInterface
    private interface LibraryRead<T> {
        T read() throws IOException, InterruptedException;
    }
}
