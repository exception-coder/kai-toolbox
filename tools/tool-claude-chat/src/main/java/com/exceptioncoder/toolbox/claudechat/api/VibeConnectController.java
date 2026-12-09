package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.service.VibeConnectService;
import com.exceptioncoder.toolbox.claudechat.service.attachments.VibeConnectAttachments.Upload;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.ModelAttribute;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;

@RestController
@RequestMapping("/api/vibe-connect/v1")
@ConditionalOnProperty(name = "toolbox.vibe-connect.enabled", havingValue = "true", matchIfMissing = true)
public class VibeConnectController {
    private static final int MAX_REQUEST_BYTES = 4 * 1024 * 1024 + 128 * 1024;
    private final VibeConnectService service;
    private final ObjectMapper json;
    private final Set<InetAddress> allowedIps;

    public VibeConnectController(VibeConnectService service, ObjectMapper json,
            @Value("${toolbox.vibe-connect.allowed-ips:}") String allowedIps) {
        this.service = service;
        this.json = json;
        this.allowedIps = Arrays.stream(allowedIps.split(",", -1))
                .map(String::strip)
                .filter(value -> !value.isEmpty())
                .map(value -> {
                    InetAddress address = literalAddress(value);
                    if (address == null || address.isLoopbackAddress() || address.isAnyLocalAddress()) {
                        throw new IllegalArgumentException("toolbox.vibe-connect.allowed-ips 只接受有效的非回环 IP 地址");
                    }
                    return address;
                })
                .collect(Collectors.toUnmodifiableSet());
    }

    @ModelAttribute
    public void authorize(HttpServletRequest request, HttpServletResponse response) {
        response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        // The container may restore a verified client address. HTTP headers are not trusted here.
        InetAddress address = literalAddress(request.getRemoteAddr());
        if (address == null || (!privateNetwork(address) && !allowedIps.contains(address))) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "客户端 IP 未获准访问");
        }
    }

    @GetMapping("/capabilities")
    public List<VibeConnectService.Capability> capabilities() {
        return service.capabilities();
    }

    @PostMapping(value = "/turns", consumes = "application/json")
    public VibeConnectService.Answer turn(HttpServletRequest request) throws IOException {
        if (request.getContentLengthLong() > MAX_REQUEST_BYTES) {
            throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "直连请求超过大小限制");
        }
        byte[] body = request.getInputStream().readNBytes(MAX_REQUEST_BYTES + 1);
        if (body.length > MAX_REQUEST_BYTES) {
            throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "直连请求超过大小限制");
        }
        TurnRequest turn;
        try {
            turn = json.readerFor(TurnRequest.class).with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readValue(body);
        } catch (IOException e) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请求必须是有效的 JSON，附件 data 必须是 Base64");
        }
        if (turn == null) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "直连请求不能为空");
        }
        return service.turn(turn.sessionId(), turn.engine(), turn.capability(), turn.message(), turn.attachments());
    }

    public record TurnRequest(String sessionId, String engine, String capability, String message, List<Upload> attachments) {}

    private static InetAddress literalAddress(String value) {
        if (value == null || !(value.matches("[0-9]{1,3}(?:\\.[0-9]{1,3}){3}")
                || (value.contains(":") && value.matches("[0-9a-fA-F:.]+")))) {
            return null;
        }
        try {
            return InetAddress.getByName(value);
        } catch (UnknownHostException e) {
            return null;
        }
    }

    private static boolean privateNetwork(InetAddress address) {
        byte[] bytes = address.getAddress();
        if (bytes.length == 16) {
            return (bytes[0] & 0xfe) == 0xfc;
        }
        int first = Byte.toUnsignedInt(bytes[0]);
        int second = Byte.toUnsignedInt(bytes[1]);
        return first == 10 || (first == 172 && second >= 16 && second <= 31) || (first == 192 && second == 168);
    }
}
