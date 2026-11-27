import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ConsultConversationPhase } from './consultConversationState'
import { useConsultResponseRecovery } from './useConsultResponseRecovery'

describe('consult response recovery', () => {
  it('终态缺回答先只读补历史，同一问的多次快照不重复补读', async () => {
    let finish!: (value: boolean) => void
    const reload = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
    const { result, rerender } = renderHook(() => useConsultResponseRecovery('session:question', 'stoppedWithoutResponse', reload))
    expect(result.current.phase).toBe('checking')
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    rerender()
    await act(async () => finish(true))
    expect(result.current.phase).toBe('stoppedWithoutResponse')
    rerender()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('补读得到回答后跟随正常状态，不再展示无回答提示', async () => {
    const reload = vi.fn().mockResolvedValue(true)
    const { result, rerender } = renderHook(({ phase }: { phase: ConsultConversationPhase }) =>
      useConsultResponseRecovery('session:question', phase, reload),
    { initialProps: { phase: 'stoppedWithoutResponse' as ConsultConversationPhase } })
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    rerender({ phase: 'idle' })
    expect(result.current.phase).toBe('idle')
  })

  it('补读失败不冒充无回答终态，手动重查只重复读取', async () => {
    const reload = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const { result } = renderHook(() => useConsultResponseRecovery('session:question', 'stoppedWithoutResponse', reload))
    await waitFor(() => expect(result.current.phase).toBe('runtimeUnavailable'))
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.phase).toBe('stoppedWithoutResponse'))
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('读取异常有界结束，不自动循环重试', async () => {
    const reload = vi.fn().mockRejectedValue(new Error('offline'))
    const { result, rerender } = renderHook(() => useConsultResponseRecovery('session:question', 'stoppedWithoutResponse', reload))
    await waitFor(() => expect(result.current.phase).toBe('runtimeUnavailable'))
    rerender()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('新会话忽略旧会话迟到的历史结果，活动轮次不触发恢复', async () => {
    let finish!: (value: boolean) => void
    const reload = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
    const { result, rerender } = renderHook(({ key, phase }: { key: string; phase: ConsultConversationPhase }) =>
      useConsultResponseRecovery(key, phase, reload),
    { initialProps: { key: 'old:question', phase: 'stoppedWithoutResponse' as ConsultConversationPhase } })
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    rerender({ key: 'new:question', phase: 'running' })
    await act(async () => finish(false))
    expect(result.current.phase).toBe('running')
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
