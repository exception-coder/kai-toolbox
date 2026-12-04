package com.exceptioncoder.toolbox.foreconsult.service;

import com.jcraft.jsch.ChannelSftp;
import com.jcraft.jsch.JSch;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

/** ERP 生产日志按已验证的日文件命名读取，只返回有界的命中上下文。 */
@Service
public class ConsultErpLogs {
    private static final int WINDOW_BYTES = 2 * 1024 * 1024;
    private static final int CONTEXT_LINES = 3;
    private static final Pattern SENSITIVE = Pattern.compile(
            "(?i)(authorization|cookie|password|passwd|token|api[-_ ]?key|secret|密码)");
    private final String password;
    private final String knownHosts;
    private final String project;

    public ConsultErpLogs(@Value("${forge.consult.erp-logs.password:}") String password,
                          @Value("${forge.consult.erp-logs.known-hosts:}") String knownHosts,
                          @Value("${forge.consult.erp-logs.project-id:}") String project) {
        this.password = password;
        this.knownHosts = knownHosts;
        this.project = project;
    }

    public String project() {
        if (password.isBlank() || knownHosts.isBlank() || project.isBlank()
                || !Files.isRegularFile(Path.of(knownHosts))) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "ERP 日志资源尚未配置");
        }
        return project;
    }

    public Result search(LocalDate date, String keyword) {
        project();
        if (date == null || date.isAfter(LocalDate.now(ZoneId.of("Asia/Shanghai")))
                || keyword == null || keyword.isBlank() || keyword.length() > 120
                || keyword.codePoints().anyMatch(Character::isISOControl)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请提供日期和单号、请求 ID 或报错关键词");
        }
        String file = "log4j" + date + ".log";
        com.jcraft.jsch.Session session = null;
        ChannelSftp channel = null;
        try {
            var ssh = new JSch();
            ssh.setKnownHosts(knownHosts);
            session = ssh.getSession("log4", "wftp.wyoooni.net", 2322);
            session.setConfig("StrictHostKeyChecking", "yes");
            session.setConfig("server_host_key", "ssh-rsa");
            session.setConfig("PreferredAuthentications", "password");
            session.setPassword(password);
            session.setTimeout(5_000);
            session.connect(5_000);
            channel = (ChannelSftp) session.openChannel("sftp");
            channel.connect(5_000);
            String path = "/" + file;
            var attributes = channel.lstat(path);
            if (!attributes.isReg()) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "日志文件不可读");
            long offset = Math.max(0, attributes.getSize() - WINDOW_BYTES);
            try (var stream = channel.get(path, null, offset)) {
                byte[] bytes = stream.readNBytes(WINDOW_BYTES);
                return new Result(file, offset, bytes.length, context(new String(bytes, StandardCharsets.UTF_8),
                        keyword, offset > 0));
            }
        } catch (com.jcraft.jsch.SftpException e) {
            throw new ResponseStatusException(e.id == ChannelSftp.SSH_FX_NO_SUCH_FILE ? HttpStatus.NOT_FOUND
                    : HttpStatus.BAD_GATEWAY, "指定日期的 ERP 日志未能读取");
        } catch (java.io.IOException | com.jcraft.jsch.JSchException e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "ERP 日志站点连接或读取失败");
        } finally {
            if (channel != null) channel.disconnect();
            if (session != null) session.disconnect();
        }
    }

    static List<List<String>> context(String text, String keyword, boolean partialStart) {
        var lines = text.lines().skip(partialStart ? 1 : 0).toList();
        var matches = new ArrayList<List<String>>();
        for (int i = lines.size() - 1; i >= 0 && matches.size() < 3; i--) {
            if (!lines.get(i).contains(keyword)) continue;
            int start = Math.max(0, i - CONTEXT_LINES);
            matches.add(lines.subList(start, Math.min(lines.size(), i + CONTEXT_LINES + 1)).stream()
                    .map(line -> SENSITIVE.matcher(line).find() ? "[敏感日志行已隐藏]"
                            : line.substring(0, Math.min(500, line.length())))
                    .toList());
            i = start;
        }
        return List.copyOf(matches);
    }

    public record Result(String file, long startByte, int scannedBytes, List<List<String>> matches) { }
}
