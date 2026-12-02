import { parseConsultRecognition, stripConsultRecognition } from './consultRecognition'
import type { ChatItem } from '@/features/claude-chat/public-api'
import { isVoiceTranscriptItem } from '@/features/claude-chat/public-api/voice'

import { browserCompletionText } from '@/lib/browserCompletion'

/** 浏览器宿主的完成指令不是业务答复。 */
export function visibleConsultAnswer(text: string, streaming = false): string {
  return stripConsultRecognition(browserCompletionText(text, streaming))
}

/** 旧咨询日志按工具调用切分文本。保留工具之后的答复及补充，原日志仍供查证。 */
export function consultAnswerItems(items: ChatItem[], waitingForAnswer = false): ChatItem[] {
  const hidden = new Set<ChatItem>()
  let candidates: ChatItem[] = []
  let toolSinceAnswer = false
  let hasMarkedAnswer = false
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'result' || item.kind === 'error') {
      candidates = []
      toolSinceAnswer = false
      hasMarkedAnswer = false
    } else if (item.kind === 'tool') {
      toolSinceAnswer = true
    } else if (item.kind === 'assistant' && item.text && !isVoiceTranscriptItem(item) && visibleConsultAnswer(item.text)) {
      const marked = parseConsultRecognition(item.text).recognition !== null
      if (marked || (toolSinceAnswer && !hasMarkedAnswer)) {
        for (const previous of candidates) hidden.add(previous)
        candidates = []
      }
      candidates.push(item)
      toolSinceAnswer = false
      hasMarkedAnswer ||= marked
    }
  }
  if (waitingForAnswer) {
    for (const pending of candidates) hidden.add(pending)
  }
  return hidden.size ? items.filter(item => !hidden.has(item)) : items
}

/** 识别块标记完整业务答复；没有可靠标记的旧记录保留原文，不按措辞猜测过程消息。 */
export function parseConsultAnswer(parts: string[]) {
  const finalIndex = parts.findLastIndex(part => parseConsultRecognition(part).recognition !== null && visibleConsultAnswer(part))
  const selected = finalIndex < 0 ? parts : parts.slice(finalIndex)
  const parsed = parseConsultRecognition(selected.join('\n\n'))
  return { ...parsed, answer: selected.map(part => visibleConsultAnswer(part)).filter(Boolean).join('\n\n') }
}
