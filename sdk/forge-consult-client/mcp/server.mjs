import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { ConsultBackendError, ForgeConsultBackendClient } from '../dist/backend.js';

const userIdPattern = /^[A-Za-z0-9_.:-]{1,100}$/;

const requestId = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:-]+$/)
  .describe('原始消息 ID 或调用方保存的唯一 ID。同一条消息重试及查结果时沿用原值。');

function scopedRequestId(tenantId, user, id) {
  return 'mcp-' + createHash('sha256').update(JSON.stringify([tenantId, user, id])).digest('hex');
}

function toolResult(task, id, user) {
  if (task.externalUserId !== user) throw new ConsultBackendError('TASK_NOT_FOUND', '任务不存在', 404);
  const action = task.result?.messageAction;
  const reply = action === 'REPLY' ? task.result.replyCandidates?.[0] : undefined;
  const evidence = task.result?.evidence?.filter(item => reply?.evidenceIds.includes(item.id))
    .map(({ id, kind, source }) => ({ id, kind, source }));
  const data = { requestId: id, status: task.status, messageAction: action ?? null,
    sessionId: task.result?.session?.id ?? null,
    reply: reply?.text ?? null, evidence: evidence ?? [],
    errorCode: task.error?.code ?? null };
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

async function runTool(user, operation) {
  if (!user) return { isError: true, content: [{ type: 'text', text: 'MISSING_OR_INVALID_CONSULT_USER_ID' }] };
  try {
    return await operation();
  } catch (error) {
    const code = error instanceof ConsultBackendError ? error.code : 'CONSULT_UNAVAILABLE';
    const retryable = error instanceof ConsultBackendError ? error.retryable : true;
    const hint = retryable ? ' 稍后查原 requestId；重试提交时沿用原 ID 和原问题。' : '';
    return { isError: true, content: [{ type: 'text', text: code + hint }] };
  }
}

function createTools(client, tenantId, user) {
  const mcp = new McpServer({ name: 'forge-consult', version: '1.0.0' });
  mcp.registerTool('consult_submit', {
    description: '提交当前员工的一条业务咨询，自动接续其历史。保留原 requestId，使用 consult_get 查询结果。只有 REPLY 且有回复正文时才对员工答复。',
    inputSchema: z.object({ requestId, description: z.string().trim().min(1).max(12000)
      .describe('当前员工的原始问题或补充消息。') }).strict(),
  }, ({ requestId: id, description }) => runTool(user, async () => {
    const task = await client.submit({ tenantId, externalUserId: user,
      requestId: scopedRequestId(tenantId, user, id), description });
    return toolResult(task, id, user);
  }));
  mcp.registerTool('consult_get', {
    description: '按原 requestId 查询当前员工的咨询。排队或执行中时稍后再查。UPDATE_ONLY 和 IGNORE 不发送答复。',
    inputSchema: z.object({ requestId }).strict(),
    annotations: { readOnlyHint: true },
  }, ({ requestId: id }) => runTool(user, async () => {
    const task = await client.find(scopedRequestId(tenantId, user, id));
    return toolResult(task, id, user);
  }));
  return mcp;
}

export function createConsultMcpServer({ client, channel, allowedOrigin }) {
  if (typeof channel.token !== 'string' || !/^[A-Za-z0-9._~+/-]{32,256}$/.test(channel.token)) {
    throw new Error('FORGE_CONSULT_MCP_TOKEN 须为 32–256 位 Bearer Token 字符');
  }
  const tokenDigest = createHash('sha256').update(channel.token).digest();
  return createServer(async (req, res) => {
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    if (req.headers.origin !== undefined && req.headers.origin !== allowedOrigin) {
      res.writeHead(403).end(); return;
    }
    const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), tokenDigest)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end(); return;
    }
    const userHeader = req.headers['x-consult-user-id'];
    const user = typeof userHeader === 'string' && userIdPattern.test(userHeader) ? userHeader : null;
    const mcp = createTools(client, channel.forgeTenant, user);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.once('close', () => { void mcp.close(); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

function required(name) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error('缺少服务端配置 ' + name);
  return value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const secret = required('FORGE_CLIENT_SECRET');
  const client = new ForgeConsultBackendClient({ baseUrl: required('FORGE_BASE_URL'),
    clientId: required('FORGE_CLIENT_ID'), getClientSecret: () => secret });
  const channel = { forgeTenant: required('FORGE_TENANT_ID'), token: required('FORGE_CONSULT_MCP_TOKEN') };
  const port = Number(process.env.FORGE_CONSULT_MCP_PORT ?? 18121);
  createConsultMcpServer({ client, channel, allowedOrigin: process.env.FORGE_CONSULT_MCP_ORIGIN })
    .listen(port, '127.0.0.1', () => console.log('Forge Consult MCP listening on 127.0.0.1:' + port));
}
