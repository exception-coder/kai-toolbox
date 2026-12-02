import type { ChatItem, MsgAttachment } from '../claude-chat/types'
import type { ArchiveTurnItem, ConsultAttRef } from './api'
import { consultAnswerItems, parseConsultAnswer } from './consultAnswer'

export function consultAttachmentRef(attachment: MsgAttachment): ConsultAttRef | null {
  // Older snapshots kept the storage path only inside the history endpoint URL.
  const path = attachment.path || (attachment.url?.startsWith('/api/claude-chat/attachments/file?')
    ? new URLSearchParams(attachment.url.split('?')[1]).get('path') : null)
  return path ? { name: attachment.name, path, mime: attachment.mime ?? null } : null
}

/** 从 chat.items 抽取「用户问 → AI 答」成对轮次。 */
export function extractTurns(items: ChatItem[]): ArchiveTurnItem[] {
  type Acc = { question: string; answerParts: string[]; atts: ConsultAttRef[]; traceId?: string | null; createdAt?: number }
  const raw: Acc[] = []
  let cur: Acc | null = null
  for (const it of consultAnswerItems(items)) {
    if (it.kind === 'user') {
      if (cur) raw.push(cur)
      const atts: ConsultAttRef[] = (it.attachments ?? [])
        .map(consultAttachmentRef)
        .filter((x): x is ConsultAttRef => x !== null)
      cur = { question: it.displayText ?? it.text, answerParts: [], atts, createdAt: it.ts }
    } else if (it.kind === 'assistant' && cur) {
      if (it.text.trim()) cur.answerParts.push(it.text)
    } else if (it.kind === 'result' && cur) {
      cur.traceId = it.traceId
    }
  }
  if (cur) raw.push(cur)
  return raw.map((t, i) => {
    const parsed = parseConsultAnswer(t.answerParts)
    return {
      turnIndex: i + 1,
      createdAt: t.createdAt,
      question: t.question,
      answer: parsed.answer,
      refMenuPaths: parsed.recognition?.menuPaths.length ? JSON.stringify(parsed.recognition.menuPaths) : undefined,
      recognizedModuleNames: parsed.recognition?.moduleNames,
      problemCategory: parsed.recognition?.problemCategory,
      recognitionStatus: parsed.recognition?.recognitionStatus,
      recognitionEvidence: parsed.recognition?.evidence,
      traceId: t.traceId,
      attachments: t.atts.length ? t.atts : undefined,
    }
  })
}
