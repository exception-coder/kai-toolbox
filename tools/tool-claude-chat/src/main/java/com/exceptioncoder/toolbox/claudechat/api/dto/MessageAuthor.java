package com.exceptioncoder.toolbox.claudechat.api.dto;

/** The authenticated sender's public identity within an authorized conversation. */
public record MessageAuthor(long userId, String displayName) {}
