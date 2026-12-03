package com.exceptioncoder.toolbox.claudechat.service;

import static org.assertj.core.api.Assertions.*;

import com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessagePage;
import java.util.List;
import org.junit.jupiter.api.Test;

class ConsultClientMessageProjectorTest {

    @Test
    void historyKeepsBusinessAnswerAndForkWhileDroppingTechnicalEvidence() {
        var page = new MessagePage(List.of(
                ChatMessageView.user("1", "表结构和代码路径发我，销售审核怎么取账期？", 1L),
                ChatMessageView.tool("2", "source_read", "src/CreditService.java", "SELECT terms FROM customer_credit", false, 2L),
                ChatMessageView.assistant("3", "进入父级授信校验时会检查父客户账期。\n\n"
                        + "```sql\nSELECT terms FROM customer_credit\n```\n\n表名：customer_credit", "turn-3", 3L)
        ), 17, false, "cursor", null);
        var result = ConsultClientMessageProjector.projectHistory(page);
        assertThat(result.items()).extracting(ChatMessageView::kind).containsExactly("user", "assistant");
        assertThat(result.items().getLast().text()).isEqualTo("进入父级授信校验时会检查父客户账期。");
        assertThat(result.items().getLast().forkAnchor()).isEqualTo("turn-3");
        assertThat(result.nextCursor()).isEqualTo("cursor");
    }

    @Test
    void legacyInstructionsAreNotExposedAsAUserQuestion() {
        String raw =
            "【业务咨询调度协议】consult-orchestration-v1\nprivate path\n用户原始问题：\n如何审核？\n\n【步骤 1：识别】\nprivate prompt";
        assertThat(ConsultClientMessageProjector.userText(raw)).isEqualTo(
            "如何审核？"
        );
        assertThat(
            ConsultClientMessageProjector.userText(
                "<consultation_history_data>private</consultation_history_data>"
            )
        ).doesNotContain("private");
    }

    @Test
    void ordinaryQuestionAndSqlRemainIntact() {
        assertThat(
            ConsultClientMessageProjector.userText(
                "请核对 SELECT * FROM orders WHERE id=7"
            )
        ).isEqualTo("请核对 SELECT * FROM orders WHERE id=7");
    }
}
