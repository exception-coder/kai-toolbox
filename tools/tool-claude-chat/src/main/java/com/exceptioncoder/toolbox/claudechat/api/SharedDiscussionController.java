package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.service.SharedDiscussionService;
import org.springframework.http.HttpStatus;
import org.springframework.core.io.PathResource;
import org.springframework.core.io.Resource;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/claude-chat/shared-sessions/{id}/discussion")
public class SharedDiscussionController {
    private final SharedDiscussionService discussion;

    public SharedDiscussionController(SharedDiscussionService discussion) {
        this.discussion = discussion;
    }

    @ModelAttribute
    public void preventCaching(jakarta.servlet.http.HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
    }

    @GetMapping
    public SharedDiscussionService.Page read(@PathVariable String id, @RequestParam(required = false) Long before) {
        return discussion.read(id, before);
    }

    @GetMapping("/{messageId}/images/{attachmentId}")
    public ResponseEntity<Resource> image(@PathVariable String id, @PathVariable long messageId,
                                          @PathVariable String attachmentId) {
        var image = discussion.image(id, messageId, attachmentId);
        return ResponseEntity.ok().contentType(MediaType.parseMediaType(image.mime()))
                .cacheControl(CacheControl.noStore()).header("X-Content-Type-Options", "nosniff")
                .body(new PathResource(image.file()));
    }

    @PutMapping
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void configure(@PathVariable String id, @RequestBody SharedDiscussionService.Mode mode) {
        discussion.configure(id, mode);
    }

    @PostMapping
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void post(@PathVariable String id, @RequestBody SharedDiscussionService.Input input) {
        discussion.post(id, input);
    }

    @PostMapping("/mention")
    @ResponseStatus(HttpStatus.ACCEPTED)
    public void mention(@PathVariable String id, @RequestBody SharedDiscussionService.Input input) {
        discussion.mention(id, input);
    }
}
