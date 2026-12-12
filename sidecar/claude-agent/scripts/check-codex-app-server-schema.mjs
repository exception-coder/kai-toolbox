import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const expectedServerRequests = [
  'account/chatgptAuthTokens/refresh',
  'applyPatchApproval',
  'attestation/generate',
  'execCommandApproval',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/call',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
].sort()

const schemaDirectory = mkdtempSync(join(tmpdir(), 'kai-codex-schema-'))
try {
  const packageJson = require.resolve('@openai/codex/package.json')
  const cli = join(dirname(packageJson), 'bin', 'codex.js')
  const generated = spawnSync(process.execPath, [cli, 'app-server', 'generate-ts', '--experimental', '--out', schemaDirectory], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (generated.status !== 0) {
    throw new Error(`Codex App Server schema generation failed: ${generated.stderr || generated.stdout}`)
  }

  const source = readFileSync(join(schemaDirectory, 'ServerRequest.ts'), 'utf8')
  const actual = [...source.matchAll(/"method":\s*"([^"]+)"/g)].map(match => match[1]).sort()
  if (JSON.stringify(actual) !== JSON.stringify(expectedServerRequests)) {
    throw new Error([
      'Codex App Server server-request schema changed.',
      `Expected: ${expectedServerRequests.join(', ')}`,
      `Actual: ${actual.join(', ')}`,
      'Update the request router and its tests before upgrading Codex.',
    ].join('\n'))
  }
  const realtimeContracts = {
    'ClientRequest.ts': ['thread/fork', 'thread/realtime/start', 'thread/realtime/stop', 'thread/realtime/appendText', 'thread/prediction/request',
      '"thread/sample"', '"thread/sample/cancel"'],
    'v2/ThreadForkParams.ts': ['threadId: string', 'config?:', 'excludeTurns?: boolean'],
    'v2/ThreadResumeParams.ts': ['threadId: string', 'excludeTurns?: boolean'],
    'v2/ThreadTurnsListParams.ts': ['threadId: string', 'limit?: number', 'sortDirection?:', 'itemsView?:'],
    'v2/ThreadTurnsListResponse.ts': ['data: Array<ThreadTurnsListTurn>'],
    'v2/ThreadTurnsListTurn.ts': ['id: string', 'status: TurnStatus', 'error: TurnError | null'],
    'ServerNotification.ts': ['thread/realtime/sdp', 'thread/realtime/transcript/delta', 'thread/realtime/transcript/done', 'thread/realtime/error', 'thread/realtime/closed', 'thread/prediction/updated'],
    'v2/ThreadPredictionRequestParams.ts': ['threadId: string', 'sourceTurnId: string'],
    'v2/ThreadPredictionUpdatedNotification.ts': ['threadId: string', 'sourceTurnId: string', 'result: ThreadPredictionResult'],
    'v2/ThreadPredictionResult.ts': ['"completed"', 'text: string | null', '"failed"'],
    'v2/ThreadSampleParams.ts': ['threadId: string', 'expectedTurnId: string', 'prompt: string', 'disableMcp?: boolean'],
    'v2/ThreadSampleResponse.ts': ['sourceTurnId: string', 'text: string | null'],
    'v2/ThreadSampleCancelParams.ts': ['requestId: RequestId'],
    'v2/ThreadRealtimeStartParams.ts': ['outputModality: RealtimeOutputModality', 'version?: RealtimeConversationVersion', 'includeStartupContext?: boolean'],
    'v2/ThreadRealtimeStartTransport.ts': ['"webrtc"', 'sdp: string'],
    'v2/ThreadRealtimeAppendTextParams.ts': ['text: string', 'role: ConversationTextRole'],
    'RealtimeConversationVersion.ts': ['"v3"'],
  }
  for (const [file, required] of Object.entries(realtimeContracts)) {
    const contract = readFileSync(join(schemaDirectory, file), 'utf8')
    for (const field of required) {
      if (!contract.includes(field)) throw new Error(`Codex realtime contract changed: ${file} missing ${field}`)
    }
  }
  console.log(`Codex App Server schema check passed (${actual.length} server request methods).`)
} finally {
  rmSync(schemaDirectory, { recursive: true, force: true })
}
