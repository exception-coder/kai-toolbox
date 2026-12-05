package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.service.SharedDiscussionService;
import org.springframework.http.HttpStatus;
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
