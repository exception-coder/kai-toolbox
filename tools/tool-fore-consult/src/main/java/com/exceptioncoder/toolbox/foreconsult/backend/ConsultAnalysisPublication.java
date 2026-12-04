package com.exceptioncoder.toolbox.foreconsult.backend;

import com.exceptioncoder.toolbox.llm.spi.ConsultationBusinessOutput;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fasterxml.jackson.databind.node.TextNode;

import java.util.Set;

/** Result projection based on the authenticated client record, including reads of existing tasks. */
final class ConsultAnalysisPublication {
    private static final Set<String> IDENTIFIERS = Set.of("id", "evidenceIds", "attachmentId", "problemKey",
            "replyProblemKeys", "messageIds", "externalUserId", "requestId", "taskId", "sessionId", "projectId", "type");

    private ConsultAnalysisPublication() {}

    static boolean isItcs(ConsultBackendStore.Client client) {
        return client != null && "it-consult-service".equals(client.appId());
    }

    static JsonNode project(ConsultBackendStore.Client client, JsonNode result) {
        if (result == null || isItcs(client) || !(result instanceof ObjectNode object)) return result;
        var visible = object.deepCopy();
        var evidenceMetadata = visible.remove("evidence");
        var session = visible.remove("session");
        if (visible.get("executionPlan") instanceof ObjectNode plan) {
            plan.putNull("owner");
            plan.putNull("sourcePath");
            plan.putNull("sourceLine");
        }
        projectText(visible);
        if (evidenceMetadata instanceof ArrayNode evidence) {
            for (JsonNode node : evidence) {
                if (node instanceof ObjectNode entry && !"SERVER_DATABASE_QUERY".equals(entry.path("kind").asText())) {
                    entry.put("source", "业务核对资料");
                    entry.put("text", "已供本轮业务核对使用。");
                }
            }
        }
        if (evidenceMetadata != null) visible.set("evidence", evidenceMetadata);
        if (session instanceof ObjectNode metadata) {
            metadata.put("title", ConsultationBusinessOutput.answer(metadata.path("title").asText()));
            visible.set("session", metadata);
        }
        return visible;
    }

    private static JsonNode projectText(JsonNode node) {
        if (node instanceof ObjectNode object) {
            object.properties().forEach(entry -> {
                if (!IDENTIFIERS.contains(entry.getKey())) {
                    entry.setValue(projectText(entry.getValue()));
                }
            });
        } else if (node instanceof ArrayNode array) {
            for (int i = 0; i < array.size(); i++) array.set(i, projectText(array.get(i)));
        } else if (node.isTextual()) {
            return TextNode.valueOf(ConsultationBusinessOutput.answer(node.textValue()));
        }
        return node;
    }
}
