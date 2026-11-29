package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.claudechat.config.FeishuLibraryPermissions;
import com.exceptioncoder.toolbox.common.forge.config.ForgeProperties;
import com.exceptioncoder.toolbox.common.forge.exception.ForbiddenException;
import com.exceptioncoder.toolbox.common.forge.service.ForgeGuardService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.web.server.ResponseStatusException;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class FeishuDocumentLibraryTest {
    private final ObjectMapper json = new ObjectMapper();

    @TempDir
    Path temporary;

    @AfterEach
    void clearAuth() {
        AuthContext.clear();
    }

    @Test
    void usesForgeRolesAndKeepsLocalReadsInsideTheRoot() throws Exception {
        Path libraryRoot = Files.createDirectory(temporary.resolve("reading-pages"));
        Files.writeString(libraryRoot.resolve("指南.md"), "# 指南");
        Files.writeString(libraryRoot.resolve("state.json"), "{}");
        Files.writeString(temporary.resolve("private.md"), "private");
        var properties = new ForgeProperties();
        properties.setSuperAdminRoleCode("SUPERUSER");
        var library = new FeishuDocumentLibrary(json, Optional.of(new ForgeGuardService(properties)),
                "", "", libraryRoot.toString(), "techFolder=技术指南", "https://tenant.feishu.cn/docx/home=开发者首页");

        assertFalse(library.available());
        AuthContext.set(new AuthPrincipal(43, "other", List.of(), List.of("menu:claude-chat"), "", Long.MAX_VALUE));
        assertFalse(library.available());
        assertThrows(ForbiddenException.class, () -> library.list("local", "", null));
        assertThrows(ForbiddenException.class, () -> library.document("cloud", "valid_token"));

        AuthContext.set(new AuthPrincipal(42, "admin", List.of("SUPERUSER"), List.of(), "", Long.MAX_VALUE));
        assertTrue(library.available());
        assertEquals(List.of("指南.md"), library.list("local", "", null).entries().stream()
                .map(FeishuDocumentLibrary.Entry::name).toList());

        AuthContext.set(new AuthPrincipal(44, "reader", List.of(), List.of(FeishuLibraryPermissions.VIEW), "", Long.MAX_VALUE));
        assertTrue(library.available());
        assertEquals("# 指南", library.document("local", "指南.md").markdown());
        assertThrows(ResponseStatusException.class, () -> library.document("local", "../private.md"));
        assertThrows(ResponseStatusException.class, () -> library.document("local", "state.json"));
        assertThrows(ResponseStatusException.class, () -> library.image("local", "指南.md", "../private.md"));

        var entries = library.list("cloud", "", null).entries();
        assertEquals(List.of("开发者首页", "技术指南"), entries.stream()
                .map(FeishuDocumentLibrary.Entry::name).toList());
        assertFalse(entries.getFirst().directory());
        assertEquals("https://tenant.feishu.cn/docx/home", entries.getFirst().url());
        assertThrows(ResponseStatusException.class, () -> library.list("cloud", entries.getFirst().id(), null));
        assertThrows(ResponseStatusException.class, () -> library.list("cloud", "otherFolder", null));
        assertThrows(ResponseStatusException.class, () -> library.document("cloud", "otherDoc"));
        assertTrue(FeishuDocumentLibrary.meetingRecord("文字记录：项目讨论"));
        assertTrue(FeishuDocumentLibrary.meetingRecord("项目例会会议纪要"));
        assertFalse(FeishuDocumentLibrary.meetingRecord("可观测性开发指南"));
    }

    @Test
    void referencesCannotBeReusedForAnotherDocumentOrEntryType() {
        var references = new FeishuLibraryReference();
        String reference = references.issue("image:docA", "asset");
        assertEquals("asset", references.resolve("image:docA", reference));
        assertThrows(ResponseStatusException.class, () -> references.resolve("image:docB", reference));
        assertThrows(ResponseStatusException.class, () -> references.resolve("docx", reference));
        assertThrows(ResponseStatusException.class, () -> references.resolve("image:docA", "other" + reference.substring(5)));
    }

    @Test
    void convertsNativeHeadingsAndLinksAndMarksUnsupportedImages() throws Exception {
        var result = new StringBuilder();
        assertTrue(FeishuDocumentLibrary.appendBlock(result, json.readTree("""
                {"block_type":3,"heading1":{"elements":[{"text_run":{"content":"快速上手"}}]}}
                """)));
        assertTrue(FeishuDocumentLibrary.appendBlock(result, json.readTree("""
                {"block_type":12,"bullet":{"elements":[{"text_run":{"content":"原文",
                 "text_element_style":{"link":{"url":"https://example.com/docs"}}}}]}}
                """)));
        assertTrue(FeishuDocumentLibrary.appendBlock(result, json.readTree("""
                {"block_type":2,"text":{"elements":[{"text_run":{"content":"← 开发者首页",
                 "text_element_style":{"link":{"url":"https%3A%2F%2Ftenant.feishu.cn%2Fdocx%2Fhome"}}}}]}}
                """)));
        assertFalse(FeishuDocumentLibrary.appendBlock(result, json.readTree("{\"block_type\":27}")));
        assertEquals("# 快速上手\n\n- [原文](<https://example.com/docs>)\n\n"
                        + "[← 开发者首页](<https://tenant.feishu.cn/docx/home>)\n\n（图片请在飞书原文查看）\n\n",
                result.toString());
    }
}
