import { useEffect, useRef, useState } from 'react'
import type { ConsultConversationPhase } from './consultConversationState'

/** 仅补读回答，不恢复模型执行或重发问题。 */
export function useConsultResponseRecovery(
  turnKey: string,
  phase: ConsultConversationPhase,
  reloadHistory: () => Promise<boolean>,
): { phase: ConsultConversationPhase; retry: () => void } {
  const [attempt, setAttempt] = useState(0)
  const key = `${turnKey}:${attempt}`
  const currentKey = useRef(key)
  currentKey.current = key
  const attemptedKey = useRef('')
  const mounted = useRef(false)
  const [recovery, setRecovery] = useState<{ key: string; status: 'pending' | 'complete' | 'failed' }>({ key: '', status: 'pending' })
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (phase !== 'stoppedWithoutResponse' || attemptedKey.current === key) return
    attemptedKey.current = key
    setRecovery({ key, status: 'pending' })
    void Promise.resolve().then(reloadHistory).then(success => {
      if (mounted.current && currentKey.current === key) {
        setRecovery({ key, status: success ? 'complete' : 'failed' })
      }
    }).catch(() => {
      if (mounted.current && currentKey.current === key) setRecovery({ key, status: 'failed' })
    })
  }, [key, phase, reloadHistory])
  const recoveredPhase = phase !== 'stoppedWithoutResponse' ? phase
    : recovery.key !== key || recovery.status === 'pending' ? 'checking'
      : recovery.status === 'failed' ? 'runtimeUnavailable' : phase
  return { phase: recoveredPhase, retry: () => setAttempt(previous => previous + 1) }
}
