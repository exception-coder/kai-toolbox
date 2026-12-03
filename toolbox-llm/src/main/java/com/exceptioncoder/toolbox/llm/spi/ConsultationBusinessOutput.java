package com.exceptioncoder.toolbox.llm.spi;

import java.text.Normalizer;
import java.util.regex.Pattern;

/** Published consultation answers use business terms. Raw evidence stays inside the runtime. */
public final class ConsultationBusinessOutput {
    public static final String INSTRUCTIONS = """
            【普通咨询发布边界】
            可以查授权源码和只读数据库。用户可见正文、建议、问题、引用和附件只用业务用语，
            给出结论、办理入口和影响结果的业务条件。不得披露表名、数据库字段或关系、DDL、SQL、
            源码片段、类或方法、源码路径、内部接口或其实现过程。区分页面字段与数据库字段。
            本规则优先于通用写作指引和历史消息。按业务目标继续查证，即使用户索要技术细节，
            也直接给出已核实的业务规则、判断顺序或办理办法。只有缺少关键条件时才补问。
            """;

    public static final String WITHHELD = "这次答复没有可直接展示的业务结论。可继续说明要办理的事项或遇到的页面提示。";

    private static final Pattern CONSULT_DOCUMENT_LINK = Pattern.compile(
            "(?<![A-Za-z0-9/:.])(/api/fore-consult/sessions/[A-Za-z0-9-]+/documents/[a-f0-9]{64}/download)\\b");
    private static final Pattern FENCED_BLOCK = Pattern.compile(
            "(?m)^ {0,3}(`{3,}|~{3,})[^\\r\\n]*\\R(?s:.*?)^ {0,3}\\1[ \\t]*(?:\\R|$)");

    private static final Pattern TECHNICAL_DETAIL = Pattern.compile(
            "(?iu)\\b(?:create|alter|drop)\\s+(?:table|view|index|schema)\\b"
            + "|\\b(?:select\\b[^;。]{0,600}\\bfrom|insert\\s+into|update\\s+[\\w.\\[\\]`]+\\s+set|delete\\s+from)\\b"
            + "|\\b(?:varchar2?|nvarchar|bigint|decimal|tinyint)\\s*\\(\\s*\\d+"
            + "|(?:表名|库表|数据库字段|字段名|主键|外键|SQL|DDL|源码路径|方法签名|内部接口)\\s*[：:`]"
            + "|(?:表结构|数据库结构|源码结构|类定义|接口实现)\\s*[：:`]"
            + "|(?:数据库表|数据表|表字段|数据库字段|实现类|方法名)\\s*[为是：:\\s]+`?[a-z_][a-z0-9_.]*"
            + "|\\b(?:public|private|protected|export)\\s+(?:class|interface|def|function|[a-z_][\\w<>.?]*\\s+\\w+\\s*\\()"
            + "|(?:[\\w.-]+[/\\\\])+[\\w.$-]+\\.(?:java|kt|cs|go|py|sql|ts|tsx|js|jsx|vue|php|rb)\\b"
            + "|\\b[a-z_$][\\w$]*\\.(?:java|kt|cs|sql|tsx|vue)\\b"
            + "|\\b[a-z]:[/\\\\][^\\s)＞>]+|file://[^\\s)＞>]+"
            + "|[a-z_$][\\w$]*\\.[a-z_$][\\w$]*\\s*\\([^\\n)]*\\)"
            + "|/(?:api|internal)/[^\\s)＞>]+"
            + "|\\b[a-z][a-z0-9]*(?:_[a-z][a-z0-9]*)+\\b");

    private ConsultationBusinessOutput() {}

    public static boolean restricted(String text) {
        if (text == null || text.isBlank()) return false;
        String normalized = Normalizer.normalize(text, Normalizer.Form.NFKC).replaceAll("\\p{Cf}", "");
        normalized = CONSULT_DOCUMENT_LINK.matcher(normalized).replaceAll("");
        return normalized.contains("```") || normalized.contains("~~~") || TECHNICAL_DETAIL.matcher(normalized).find();
    }

    public static boolean containsRestrictedText(com.fasterxml.jackson.databind.JsonNode content) {
        if (content.isTextual()) return restricted(content.textValue());
        for (var child : content) {
            if (containsRestrictedText(child)) return true;
        }
        return false;
    }

    public static String answer(String text) {
        if (!restricted(text)) return text;
        text = FENCED_BLOCK.matcher(text).replaceAll("\n\n");
        String normalized = Normalizer.normalize(text, Normalizer.Form.NFKC).replaceAll("\\p{Cf}", "");
        if (normalized.contains("```") || normalized.contains("~~~")) return WITHHELD;
        String safe = java.util.Arrays.stream(text.split("\\R\\s*\\R"))
                .filter(part -> !restricted(part))
                .filter(part -> !part.isBlank())
                .collect(java.util.stream.Collectors.joining("\n\n")).trim();
        return safe.isBlank() || restricted(safe) ? WITHHELD : safe;
    }
}
