package com.exceptioncoder.toolbox.claudechat.config;

import com.exceptioncoder.toolbox.common.forge.model.PermissionDef;
import com.exceptioncoder.toolbox.common.forge.service.PermissionContributor;
import org.springframework.stereotype.Component;

import java.util.List;

@Component
public class FeishuLibraryPermissions implements PermissionContributor {
    public static final String VIEW = "claude-chat:btn:feishu-documents";

    @Override
    public List<PermissionDef> permissions() {
        return List.of(PermissionDef.button(VIEW, "查看飞书文档", "claude-chat", "menu:claude-chat", 10));
    }
}
