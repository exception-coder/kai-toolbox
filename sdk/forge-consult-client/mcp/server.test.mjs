import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ForgeConsultBackendClient } from '../dist/backend.js';
import { createConsultMcpServer } from './server.mjs';

const channel = { ailyTenant: '7283059256756502547', ailyAgent: 'agent-test',
  ailySecret: 'fixture-key', forgeTenant: 'fixture-tenant' };
const employee = '7620774801438674448';
const colleague = '7620774801438674449';

function token(user = employee, { tenant = channel.ailyTenant, agent = channel.ailyAgent,
  exp = Math.floor(Date.now() / 1000) + 60, key = channel.ailySecret } = {}) {
  const header = Buffer.from('{"alg":"HS256"}').toString('base64url');
  const payload = Buffer.from(`{"tenant_id":${tenant},"user_id":${user},"agent_id":${JSON.stringify(agent)},"exp":${exp}}`)
    .toString('base64url');
  const input = header + '.' + payload;
  return input + '.' + createHmac('sha256', key).update(input).digest('base64url');
}

test('MCP 工具通过真实 SDK 路由接续员工会话，重复消息及查询均按员工隔离', async t => {
  const seen = [];
  const tasks = new Map();
  const sessions = new Map();
  const client = new ForgeConsultBackendClient({
    baseUrl: 'http://localhost', clientId: 'test-channel', getClientSecret: () => 's'.repeat(43),
    async fetch(input, init) {
      const url = new URL(input);
      if (url.pathname.endsWith('/token')) return Response.json({
        access_token: 'fct_' + 't'.repeat(43), token_type: 'Bearer', expires_in: 60,
      });
      if (init.method === 'GET') {
        const task = tasks.get(url.searchParams.get('requestId'));
        return task ? Response.json(task) : Response.json({ code: 'TASK_NOT_FOUND' }, { status: 404 });
      }
      const taskInput = JSON.parse(init.body);
      seen.push(taskInput);
      assert.equal(taskInput.tenantId, channel.forgeTenant);
      const stored = tasks.get(taskInput.requestId);
      if (stored) return Response.json(stored);
      const user = taskInput.externalUserId;
      let history = sessions.get(user);
      if (!history) sessions.set(user, history = []);
      const session = { id: 'session-' + sessions.size, externalUserId: user };
      const ignored = taskInput.description === '谢谢';
      const reply = ignored ? [] : [{ text: history[0] ?? taskInput.description, evidenceIds: [] }];
      history.push(taskInput.description);
      const task = { taskId: String(tasks.size + 1), requestId: taskInput.requestId, externalUserId: user,
        status: 'SUCCEEDED', result: { session, messageAction: ignored ? 'IGNORE' : 'REPLY',
          evidence: [], replyCandidates: reply } };
      tasks.set(taskInput.requestId, task);
      return Response.json(task);
    },
  });
  const server = createConsultMcpServer({ client, channel }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const endpoint = new URL('http://127.0.0.1:' + server.address().port + '/mcp');
  async function connect(user) {
    const client = new Client({ name: 'aily-fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { 'x-aily-jwt': token(user) } },
    }));
    t.after(() => client.close());
    return client;
  }
  const first = await connect(employee);
  assert.deepEqual((await first.listTools()).tools.map(tool => tool.name), ['consult_submit', 'consult_get']);
  const submit = (agent, requestId, description) => agent.callTool({ name: 'consult_submit', arguments: { requestId, description } });
  const get = (agent, requestId) => agent.callTool({ name: 'consult_get', arguments: { requestId } });
  await submit(first, 'message-1', '样衣怎么扫码？');
  const initial = (await get(first, 'message-1')).structuredContent;
  await first.close();
  const second = await connect(employee);
  const continuation = (await submit(second, 'message-2', '手机端怎么操作？')).structuredContent;
  assert.equal(continuation.reply, '样衣怎么扫码？');
  assert.equal(continuation.sessionId, initial.sessionId);
  await submit(second, 'message-2', '手机端怎么操作？');
  assert.equal(tasks.size, 2);
  const other = await connect(colleague);
  assert.equal((await get(other, 'message-1')).isError, true);
  const otherResult = (await submit(other, 'message-1', '不同业务员工')).structuredContent;
  assert.notEqual(otherResult.sessionId, initial.sessionId);
  assert.equal(seen.at(-1).externalUserId, 'aily:' + colleague);
  assert.equal(seen[0].externalUserId, 'aily:' + employee);
  const ignoring = (await submit(second, 'message-3', '谢谢')).structuredContent;
  assert.equal(ignoring.messageAction, 'IGNORE');
  assert.equal(ignoring.reply, null);

  for (const [headers, status] of [
    [{}, 401],
    [{ 'x-aily-jwt': token(employee, { key: 'other-key' }) }, 401],
    [{ 'x-aily-jwt': token(employee, { exp: 1 }) }, 401],
    [{ 'x-aily-jwt': token(employee, { tenant: '7283059256756502548' }) }, 401],
    [{ 'x-aily-jwt': token(employee, { agent: 'unbound' }) }, 401],
    [{ 'x-aily-jwt': token(), origin: 'https://untrusted.invalid' }, 403],
  ]) {
    assert.equal((await fetch(endpoint, { method: 'POST', headers })).status, status);
  }
});
