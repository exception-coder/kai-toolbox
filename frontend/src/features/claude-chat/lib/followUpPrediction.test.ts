import { expect, it } from 'vitest'
import { currentFollowUpPrediction, restoreFollowUpPrediction, saveFollowUpPrediction } from './followUpPrediction'

it('rejects another session, native thread, source turn or running engine despite a cached preview', () => {
  const prediction = { sessionId: 'forge-a', sdkSessionId: 'native-a', sourceTurnId: 'turn-a', text: '检查下一步' }
  const context = { ...prediction, running: false, engine: 'codex' }
  expect(currentFollowUpPrediction(prediction, context)).toEqual(prediction)
  const claude = { ...prediction, engine: 'claude' as const }
  expect(currentFollowUpPrediction(claude, { ...context, engine: 'claude' })).toEqual(claude)
  expect(currentFollowUpPrediction(claude, context)).toBeNull()
  for (const changed of [{ sessionId: 'forge-b' }, { sdkSessionId: 'native-b' }, { sourceTurnId: 'turn-b' }, { running: true }, { engine: 'claude' }]) {
    expect(currentFollowUpPrediction(prediction, { ...context, ...changed })).toBeNull()
  }
})

it('does not restore a saved suggestion for another user or behind a newer user message', () => {
  const prediction = { sessionId: 'forge-a', sdkSessionId: 'native-a', sourceTurnId: 'turn-a', text: '检查下一步' }
  saveFollowUpPrediction('alice', 'forge-a', prediction)
  const assistant = { kind: 'assistant' as const, id: 'first', text: '回复', forkAnchor: 'turn-a' }
  const user = { kind: 'user' as const, id: 'second', text: '后续请求' }
  expect(restoreFollowUpPrediction('alice', 'forge-a', 'native-a', [assistant], false, 'codex')).toEqual(prediction)
  expect(restoreFollowUpPrediction('other', 'forge-a', 'native-a', [assistant], false, 'codex')).toBeNull()
  expect(restoreFollowUpPrediction('alice', 'forge-a', 'native-a', [assistant, user], false, 'codex')).toBeNull()
  saveFollowUpPrediction('alice', 'forge-a', null)
})
