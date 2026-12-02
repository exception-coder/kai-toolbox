import { describe, expect, it } from 'vitest'
import { extractTurns } from './consultTurns'
import { parseConsultAnswer } from './consultAnswer'

const recognition = '\n<<<CONSULT_RECOGNITION>>>\n{"recognitionStatus":"PARTIAL","moduleNames":["销售"],"evidence":["RUNTIME_DATA"]}\n<<<END_CONSULT_RECOGNITION>>>'

describe('咨询轮次归档', () => {
  it('保留每轮上传的原始路径并兼容旧版已鉴权附件地址', () => {
    const legacy = '/api/claude-chat/attachments/file?path=private%2F1.png&access_token=expired'
    const turns = extractTurns([
      { kind: 'user', id: 'older', text: '第一张', attachments: [{ name: 'image.png', url: legacy }] },
      { kind: 'user', id: 'next', text: '第二张', attachments: [{ name: 'image.png', path: 'private/2.png', url: 'blob:expired' }] },
    ])
    expect(turns.map(turn => turn.attachments?.[0].path)).toEqual(['private/1.png', 'private/2.png'])
    expect(JSON.stringify(turns)).not.toMatch(/access_token|blob:/)
  })
  it('移除浏览器回执标记，保留失败说明和 Markdown 中引用的原文', () => {
    const marker = '::browser-complete{title="Could not access browser"}'
    const quoted = ['示例：', '```text', marker, '```'].join('\n')
    const parts = ['正在核对。', marker, marker + '请在原咨询检查登录。', quoted]
    expect(parseConsultAnswer(parts).answer).toBe(['正在核对。', '请在原咨询检查登录。', quoted].join('\n\n'))
  })

  it('税费案例只归档完整答复，保留原始提问时间和识别证据', () => {
    const turns = extractTurns([
      { kind: 'user', id: 'u', text: '什么情况', ts: 1794477428094 },
      { kind: 'assistant', id: 'a1', text: '差额正好是税费，我继续核对。' },
      { kind: 'assistant', id: 'a2', text: '单头金额与明细不一致，尚未修改。' + recognition },
    ])
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ createdAt: 1794477428094,
      answer: '单头金额与明细不一致，尚未修改。', recognitionStatus: 'PARTIAL',
      recognitionEvidence: ['RUNTIME_DATA'] })
  })

  it('不按关键词删除旧回答，也不把没有最终标记的内容丢掉', () => {
    expect(parseConsultAnswer(['已确认记录。', '我继续查是用户要求，不是处理成功。']).answer)
      .toBe('已确认记录。\n\n我继续查是用户要求，不是处理成功。')
    expect(parseConsultAnswer(['已有依据', '未完成<<<CONSULT_RECOGNITION>>>']).answer)
      .toBe('已有依据\n\n未完成')
    expect(parseConsultAnswer(['完整正文', recognition])).toMatchObject({
      answer: '完整正文', recognition: { recognitionStatus: 'PARTIAL' },
    })
  })

  it('使用最后一次完整结论并保留后续纠正，不串入下一轮', () => {
    expect(parseConsultAnswer(['旧结论' + recognition, '修正结论' + recognition, '补充：尚未执行']).answer)
      .toBe('修正结论\n\n补充：尚未执行')
    const turns = extractTurns([
      { kind: 'user', id: 'u1', text: '问题一', ts: 100 },
      { kind: 'assistant', id: 'a1', text: '答案一' + recognition },
      { kind: 'user', id: 'u2', text: '问题二', ts: 200 },
    ])
    expect(turns.map(t => [t.createdAt, t.answer])).toEqual([[100, '答案一'], [200, '']])
  })
})
