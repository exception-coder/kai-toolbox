package com.exceptioncoder.toolbox.claudechat.service;

import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;

/** A reference is issued only for entries reached through a configured directory. */
final class FeishuLibraryReference {
    private final byte[] key = new byte[32];

    FeishuLibraryReference() {
        new SecureRandom().nextBytes(key);
    }

    String issue(String kind, String token) {
        return token + "." + Base64.getUrlEncoder().withoutPadding().encodeToString(signature(kind, token));
    }

    String resolve(String kind, String reference) {
        if (reference.matches("[A-Za-z0-9_-]{1,128}\\.[A-Za-z0-9_-]{43}")) {
            int separator = reference.indexOf('.');
            String token = reference.substring(0, separator);
            byte[] supplied = Base64.getUrlDecoder().decode(reference.substring(separator + 1));
            if (MessageDigest.isEqual(supplied, signature(kind, token))) {
                return token;
            }
        }
        throw new ResponseStatusException(HttpStatus.NOT_FOUND, "请从技术文档目录重新打开");
    }

    private byte[] signature(String kind, String token) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal((kind + ":" + token).getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("无法校验飞书文档引用", e);
        }
    }
}
