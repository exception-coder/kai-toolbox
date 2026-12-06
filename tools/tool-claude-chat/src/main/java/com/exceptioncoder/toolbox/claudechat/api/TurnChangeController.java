package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.service.changes.TurnChangeService;
import com.exceptioncoder.toolbox.claudechat.service.changes.TurnChangeRecord;
import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatSessionAccessPolicy;
import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import java.util.List;

/** 当前会话的轮次文件变更与人工审核。 */
@RestController
@RequestMapping("/api/claude-chat/sessions/{id}/changes")
public class TurnChangeController {
    private final TurnChangeService changes;
    private final ClaudeChatSessionAccessPolicy access;
    public TurnChangeController(TurnChangeService changes, ClaudeChatSessionAccessPolicy access) {
        this.changes = changes;
        this.access = access;
    }
    /** 有界分页，返回第 21 条仅用于判断下一页。 */
    @GetMapping
    public List<TurnChangeRecord> list(@PathVariable String id, @RequestParam(defaultValue = "") String q,
                                      @RequestParam(defaultValue = "") String turnId, @RequestParam(defaultValue = "0") int offset) {
        if (!access.canInteractCurrentUser(id)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "当前用户不能读取该会话的变更记录");
        }
        if (q.length() > 200 || turnId.length() > 100 || offset < 0 || offset > 100000) throw new IllegalArgumentException("检索参数超限");
        return changes.list(id, q, turnId, offset);
    }

    @PostMapping("/{turnId}/structure-review")
    public TurnChangeRecord.StructureReview confirm(@PathVariable String id, @PathVariable String turnId,
                                                     @RequestBody ReviewSnapshot snapshot) {
        if (!access.canAccessCurrentUser(id)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "当前用户不能确认该会话的结构审核");
        }
        return changes.confirmStructureReview(id, turnId, snapshot.endedAt(),
                AuthContext.current().map(AuthPrincipal::userId).orElse(null));
    }

    public record ReviewSnapshot(long endedAt) { }
}
