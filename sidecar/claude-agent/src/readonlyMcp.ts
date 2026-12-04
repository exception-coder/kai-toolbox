import { synchronizeConsultSource } from './consultSourceSync.js'
import { consultWebTool, callConsultWeb } from './consultWebTool.js'
import { execFile } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, realpathSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { TextDecoder } from 'node:util'
import { validateReadonlySql } from './readonlyPolicy.js'
import { knowledgeQueryTool, queryKnowledge } from './knowledgeQuery.js'
import { consultDocumentTool, designConsultDocumentTool, previewConsultDocumentTool } from './consultDocuments.js'
import { callConsultDocumentTool } from './consultDocumentMcp.js'
import { consultAttachmentTool, readConsultAttachment } from './consultAttachments.js'
import { consultHistoryTool, readConsultHistory } from './consultHistory.js'
import { consultGitHistoryTool, queryConsultGitHistory } from './consultGitHistory.js'
import { sourceProjectsTool, sourceRouting, callSourceProjects } from './consultSourceProjects.js'

type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const API_BASE = (process.env.TOOLBOX_API_BASE || '').replace(/\/+$/, '')
const DEFAULT_SOURCE_ROOT = resolveSourceRoot(process.env.TOOLBOX_SOURCE_ROOT)
const externalSource = process.env.TOOLBOX_SESSION_ID?.startsWith('external-') === true
const sourceRootScope = new AsyncLocalStorage<string>()
function sourceRoot(): string { return sourceRootScope.getStore() ?? DEFAULT_SOURCE_ROOT ?? '' }
const ERP_STANDBY_SCHEMA_PATH = resolveSchemaPath(process.env.ERP_STANDBY_SCHEMA_PATH)
const sourceTools = sourceRoot() || externalSource ? [
  sourceProjectsTool,
  consultGitHistoryTool,
  {
    name: 'source_context',
    description: '按页面 URL 定位源码路由并列出相关项目的入口和子目录。已知范围时可直接搜索或读取源码。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '用户的完整业务问题，保留菜单、按钮、提示和业务对象' },
        url: { type: 'string', description: '可选页面 URL 或 action 路径；未传时会从 question 中识别' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    annotations: readonlyAnnotations(),
  },
  {
    name: 'source_search',
    description: '在相关文件或子目录按菜单文案、字段和业务词直接搜索源码。已知范围时直接搜索，目录未知时可用 source_context 找候选。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要搜索的文本，不按正则解释' },
        path: { type: 'string', description: '相关源码文件或子目录；不得是源码根目录' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写，默认否' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回命中数，默认 80' },
      },
      required: ['query', 'path'],
      additionalProperties: false,
    },
    annotations: readonlyAnnotations(),
  },
  {
    name: 'source_read',
    description: '分段读取当前业务系统源码目录内的文本文件，并返回带行号的内容。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对源码根目录的文件路径' },
        startLine: { type: 'integer', minimum: 1, description: '起始行，默认 1' },
        endLine: { type: 'integer', minimum: 1, description: '结束行，默认起始行后 399 行，单次最多 800 行' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: readonlyAnnotations(),
  },
] : []

const standbySchemaTools = ERP_STANDBY_SCHEMA_PATH ? [
  {
    name: 'erp_standby_schema_search',
    description: '搜索 ERP 生产备库 DDL 快照中的真实表、视图和字段。用于确认备库可用对象；名称相似结果仅是候选，不等于替代关系。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '表名、视图名或字段名关键词' },
        maxResults: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回对象数，默认 20' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: readonlyAnnotations(),
  },
  {
    name: 'erp_standby_validate_sql',
    description: '输出 ERP 生产查询 SQL 前的强制静态校验：核对 FROM/JOIN 对象是否存在于生产备库 DDL 快照，并核对可明确归属的别名字段。只校验，不执行 SQL。',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: '准备交付给 ERP 生产备库执行的单条 SELECT/WITH SQL' },
      },
      required: ['sql'],
      additionalProperties: false,
    },
    annotations: readonlyAnnotations(),
  },
] : []

const resourceTools = ['consult_resources', 'consult_resource_query'].map(name => ({
  name,
  description: name === 'consult_resources' ? '发现本咨询范围内已经绑定的数据库，按系统、环境和用途选择 bindingId。不返回凭据。'
    : '使用 bindingId 执行只读 SQL。服务器按数据库类型评估执行计划。风险过高或大批量无法评估时，原 SQL 不执行。根据用户已有条件优化一次再查；仍有风险时说明原因与未执行状态。标明未评估及结果截断，不能把样本当全量。',
  inputSchema: name === 'consult_resources' ? { type: 'object', properties: {}, additionalProperties: false }
    : { type: 'object', properties: { bindingId: { type: 'string' }, sql: { type: 'string' } },
      required: ['bindingId', 'sql'], additionalProperties: false },
  annotations: readonlyAnnotations(),
}))
const sourceSynchronizationEnabled = Boolean(API_BASE && process.env.TOOLBOX_SESSION_ID && process.env.CONSULT_RESOURCE_TOKEN)
const projectedSourceTools = sourceTools.map(tool => tool.name === 'source_projects' ? tool : ({ ...tool,
  ...(sourceSynchronizationEnabled ? {
    description: `读取前由可信服务端安全同步已授权项目；失败会说明本地证据范围，不授予任意Git写命令。${tool.description.replace('不联网，', '')}`,
    annotations: { ...tool.annotations, readOnlyHint: false },
  } : {}),
  inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
    project: { type: 'string', description: 'source_projects 返回的候选 id；自动识别时必填，禁止自行传目录' },
  } },
}))
const tools = [...(API_BASE && process.env.TOOLBOX_SESSION_ID
  ? [...resourceTools, consultWebTool, ...(process.env.CONSULT_RESOURCE_TOKEN
    ? [consultDocumentTool, designConsultDocumentTool, previewConsultDocumentTool, consultAttachmentTool, consultHistoryTool] : [])] : []),
  ...(API_BASE && externalSource && process.env.CONSULT_RESOURCE_TOKEN ? [{
    name: 'consult_erp_logs',
    description: '只读搜索指定日期的 ERP 生产日文件末段。用单号、请求 ID 或报错文字搜索，并返回命中前后的日志，不限 ERROR 级别。',
    inputSchema: { type: 'object', properties: {
      date: { type: 'string', description: '日志日期 YYYY-MM-DD，按北京时间' },
      keyword: { type: 'string', description: '单号、请求 ID 或报错原文，按字面匹配' },
    }, required: ['date', 'keyword'], additionalProperties: false },
    annotations: readonlyAnnotations(),
  }] : []),
  knowledgeQueryTool,
  ...projectedSourceTools, ...standbySchemaTools]
const SKIPPED_DIRECTORIES = new Set([
  '.git', '.idea', '.vscode', 'node_modules', 'target', 'dist', 'build', 'out', 'coverage', '.next', '.cache',
  'graphify-out',
])
const SOURCE_EXTENSIONS = new Set([
  '.java', '.kt', '.kts', '.xml', '.jsp', '.jspx', '.js', '.jsx', '.ts', '.tsx', '.vue', '.css', '.scss', '.wxml', '.wxss', '.wxs',
  '.html', '.htm', '.sql', '.properties', '.yml', '.yaml', '.json', '.md', '.txt', '.py', '.go', '.dart',
  '.cs', '.php', '.rb', '.sh', '.ps1', '.bat', '.cmd', '.gradle', '.groovy', '.toml', '.ini', '.conf',
])
const SOURCE_FILE_NAMES = new Set(['dockerfile', 'makefile', 'pom.xml'])
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024
const MAX_SCANNED_FILES = 12_000
const MAX_OUTPUT_CHARS = 180_000
const routeMapPaths = new Map<string, Promise<string[]>>()

function readonlyAnnotations(): Record<string, boolean> {
  return {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }
}

function resolveSourceRoot(value?: string): string | null {
  if (!value?.trim()) return null
  try {
    const root = realpathSync(resolve(value.trim()))
    return statSync(root).isDirectory() ? root : null
  } catch {
    return null
  }
}

function resolveSchemaPath(value?: string): string | null {
  if (!value?.trim()) return null
  try {
    const path = realpathSync(resolve(value.trim()))
    return statSync(path).isFile() ? path : null
  } catch {
    return null
  }
}

type StandbyObject = {
  name: string
  type: 'TABLE' | 'VIEW'
  columns: string[]
}

let standbyCatalog: Map<string, StandbyObject> | null = null

function loadStandbyCatalog(): Map<string, StandbyObject> {
  if (!ERP_STANDBY_SCHEMA_PATH) throw new Error('ERP 生产备库结构快照未配置')
  if (standbyCatalog) return standbyCatalog
  const ddl = decodeSourceFile(ERP_STANDBY_SCHEMA_PATH)
  const catalog = new Map<string, StandbyObject>()
  const objectPattern = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(TABLE|VIEW)\s+(?:"[^"]+"\.)?(?:"([^"]+)"|([A-Z0-9_$#]+))([\s\S]*?)(?=^\s*(?:CREATE|DROP|ALTER|COMMENT|GRANT)\s|(?![\s\S]))/gim
  for (const match of ddl.matchAll(objectPattern)) {
    const type = match[1].toUpperCase() as StandbyObject['type']
    const name = (match[2] || match[3]).toUpperCase()
    const explicitColumns = [...match[4].matchAll(/^\s*"([^"]+)"\s+/gm)]
      .map(column => column[1].toUpperCase())
    const viewProjection = type === 'VIEW' ? match[4].match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ?? '' : ''
    const projectedColumns = [...viewProjection.matchAll(/\.\s*"([^"]+)"|\bAS\s+"([^"]+)"/gi)]
      .map(column => (column[1] || column[2]).toUpperCase())
    const columns = explicitColumns.length ? explicitColumns : projectedColumns
    catalog.set(name, { name, type, columns: [...new Set(columns)] })
  }
  standbyCatalog = catalog
  return catalog
}

function standbySchemaSearch(args: Record<string, unknown>): Record<string, unknown> {
  const query = typeof args.query === 'string' ? args.query.trim().toUpperCase() : ''
  if (!query) throw new Error('erp_standby_schema_search.query 不能为空')
  const maxResults = clampInteger(args.maxResults, 20, 1, 50)
  const catalog = loadStandbyCatalog()
  const matches = [...catalog.values()]
    .map(object => ({
      object,
      nameMatch: object.name.includes(query),
      matchingColumns: object.columns.filter(column => column.includes(query)).slice(0, 30),
    }))
    .filter(result => result.nameMatch || result.matchingColumns.length)
    .sort((left, right) => Number(right.nameMatch) - Number(left.nameMatch)
      || left.object.name.localeCompare(right.object.name))
    .slice(0, maxResults)
  return textResult(JSON.stringify({
    schemaPath: ERP_STANDBY_SCHEMA_PATH,
    objectCount: catalog.size,
    results: matches.map(({ object, matchingColumns }) => ({ ...object, matchingColumns })),
  }, null, 2))
}

function normalizeSqlIdentifier(value: string): string {
  const parts = value.split('.')
  return parts[parts.length - 1].replaceAll('"', '').toUpperCase()
}

function candidateObjects(name: string, catalog: Map<string, StandbyObject>): Array<Pick<StandbyObject, 'name' | 'type'>> {
  const tokens = name.split(/[_$#]+/).filter(token => token.length >= 3)
  return [...catalog.values()]
    .map(object => ({ object, score: tokens.reduce((score, token) => score + Number(object.name.includes(token)), 0) }))
    .filter(result => result.score > 0)
    .sort((left, right) => right.score - left.score || left.object.name.localeCompare(right.object.name))
    .slice(0, 8)
    .map(result => ({ name: result.object.name, type: result.object.type }))
}

function validateStandbySql(args: Record<string, unknown>): Record<string, unknown> {
  const sql = typeof args.sql === 'string' ? args.sql.trim() : ''
  const violation = validateReadonlySql(sql)
  if (violation) throw new Error(`已拒绝：${violation}`)
  const catalog = loadStandbyCatalog()
  const references = [...sql.matchAll(/\b(?:FROM|JOIN)\s+((?:"[^"]+"|[A-Z0-9_$#]+)(?:\s*\.\s*(?:"[^"]+"|[A-Z0-9_$#]+))?)(?:\s+(?:AS\s+)?("?[A-Z][A-Z0-9_$#]*"?))?/gi)]
    .filter(match => !match[1].trim().startsWith('('))
    .map(match => ({ name: normalizeSqlIdentifier(match[1].replace(/\s/g, '')), alias: match[2]?.replaceAll('"', '').toUpperCase() }))
  const uniqueReferences = [...new Map(references.map(reference => [reference.name, reference])).values()]
  const aliases = new Map<string, StandbyObject>()
  for (const reference of references) {
    const object = catalog.get(reference.name)
    if (object) aliases.set(reference.alias || reference.name, object)
  }
  const missingObjects = uniqueReferences
    .filter(reference => !catalog.has(reference.name))
    .map(reference => ({ name: reference.name, candidates: candidateObjects(reference.name, catalog) }))
  const missingColumns = [...sql.matchAll(/\b("?[A-Z][A-Z0-9_$#]*"?)\s*\.\s*("?[A-Z][A-Z0-9_$#]*"?)/gi)]
    .map(match => ({ alias: match[1].replaceAll('"', '').toUpperCase(), column: match[2].replaceAll('"', '').toUpperCase() }))
    .filter(reference => aliases.has(reference.alias))
    .filter(reference => aliases.get(reference.alias)!.columns.length > 0)
    .filter(reference => !aliases.get(reference.alias)!.columns.includes(reference.column))
  const unknownColumnObjects = [...new Set([...aliases.values()]
    .filter(object => object.columns.length === 0)
    .map(object => object.name))]
  const objects = uniqueReferences
    .filter(reference => catalog.has(reference.name))
    .map(reference => catalog.get(reference.name)!)
  return textResult(JSON.stringify({
    valid: references.length > 0 && missingObjects.length === 0 && missingColumns.length === 0,
    schemaPath: ERP_STANDBY_SCHEMA_PATH,
    checkedObjects: objects,
    missingObjects,
    missingColumns,
    warnings: [
      ...(references.length ? [] : ['未能从 SQL 的 FROM/JOIN 中识别校验对象']),
      ...(unknownColumnObjects.length ? [`以下对象未能从 DDL 推导字段，未执行字段级判定：${unknownColumnObjects.join(', ')}`] : []),
      '候选对象只表示名称相关，不证明表与视图存在替代关系。',
      '未带对象别名且无法唯一归属的字段不做自动判定。',
    ],
  }, null, 2))
}

function resolveWithinSourceRoot(requestedPath: string): string {
  if (!sourceRoot()) throw new Error('当前会话未绑定可读取的源码目录')
  const unresolved = resolve(sourceRoot(), requestedPath || '.')
  const unresolvedRelative = relative(sourceRoot(), unresolved)
  if (unresolvedRelative === '..' || unresolvedRelative.startsWith('..' + sep) || isAbsolute(unresolvedRelative)) {
    throw new Error('请求路径超出当前会话源码目录')
  }
  const candidate = realpathSync(unresolved)
  const rel = relative(sourceRoot(), candidate)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('请求路径超出当前会话源码目录')
  }
  if (rel.split(sep).some(part => part.toLowerCase() === 'graphify-out')) {
    throw new Error('咨询源码工具不读取代码图谱目录')
  }
  return candidate
}

function decodeSourceFile(path: string): string {
  const buffer = readFileSync(path)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return new TextDecoder('gb18030').decode(buffer)
  }
}

function isSourceFile(path: string): boolean {
  const normalized = path.replace(/\\/g, '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  const dot = name.lastIndexOf('.')
  return SOURCE_FILE_NAMES.has(name) || (dot >= 0 && SOURCE_EXTENSIONS.has(name.slice(dot)))
}

function textResult(text: string, isError = false): Record<string, unknown> {
  return { content: [{ type: 'text', text: text.slice(0, MAX_OUTPUT_CHARS) }], ...(isError ? { isError: true } : {}) }
}

function walkSourceFiles(target: string, onFile: (path: string) => boolean): number {
  let scannedFiles = 0

  const visit = (path: string): boolean => {
    if (scannedFiles >= MAX_SCANNED_FILES) return false
    const stat = statSync(path)
    if (stat.isFile()) {
      scannedFiles++
      if (isSourceFile(path) && stat.size <= MAX_SOURCE_FILE_BYTES) return onFile(path)
      return true
    }
    if (!stat.isDirectory()) return true
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name))) continue
      if (!visit(resolve(path, entry.name))) return false
    }
    return true
  }

  visit(target)
  return scannedFiles
}

function findTextMatches(target: string, query: string, caseSensitive: boolean, maxResults: number): {
  results: string[]
  scannedFiles: number
} {
  const needle = caseSensitive ? query : query.toLocaleLowerCase()
  const results: string[] = []
  const scannedFiles = walkSourceFiles(target, path => {
    const lines = decodeSourceFile(path).split(/\r?\n/)
    const displayPath = relative(sourceRoot()!, path)
    for (let index = 0; index < lines.length && results.length < maxResults; index++) {
      const haystack = caseSensitive ? lines[index] : lines[index].toLocaleLowerCase()
      if (haystack.includes(needle)) results.push(`${displayPath}:${index + 1}: ${lines[index].trim()}`)
    }
    return results.length < maxResults
  })
  return { results, scannedFiles }
}

function findFilesByName(target: string, fileName: string, maxResults: number): string[] {
  const results: string[] = []
  const visit = (path: string): boolean => {
    const stat = statSync(path)
    if (!stat.isDirectory()) return true
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name))) continue
      const child = resolve(path, entry.name)
      if (entry.isFile() && entry.name.toLocaleLowerCase() === fileName.toLocaleLowerCase()) {
        results.push(child)
        if (results.length >= maxResults) return false
      }
      if (entry.isDirectory() && !visit(child)) return false
    }
    return true
  }
  visit(target)
  return results
}

function runFile(file: string, args: string[], options: {
  cwd: string
  timeout: number
  maxBuffer: number
}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, {
      ...options,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(error)
      else resolvePromise(stdout.trim())
    })
  })
}

function extractActionUrl(question: string, explicitUrl: string): string {
  const raw = explicitUrl.trim() || question.match(/(?:https?:\/\/[^\s]+)?\/[A-Za-z0-9_./-]+\.action(?:\?[^\s]*)?/i)?.[0] || ''
  if (!raw) return ''
  try {
    const pathname = raw.startsWith('http') ? new URL(raw).pathname : raw.split('?')[0]
    return decodeURIComponent(pathname).replace(/^\/+/, '')
  } catch {
    return raw.split('?')[0].replace(/^\/+/, '')
  }
}

function splitOutputLines(output: string, maxResults: number): string[] {
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, maxResults)
}

async function findRouteMaps(): Promise<string[]> {
  if (!sourceRoot()) return []
  const root = sourceRoot()
  if (!routeMapPaths.has(root)) {
    routeMapPaths.set(root, runFile('rg', [
      '--files', sourceRoot(),
      '--glob', 'url-route-map.md',
      '--iglob', '!**/graphify-out/**',
      '--glob', '!node_modules/**',
      '--glob', '!target/**',
    ], { cwd: sourceRoot(), timeout: 5_000, maxBuffer: 256 * 1024 })
      .then(output => splitOutputLines(output, 8))
      .catch(() => []))
  }
  return routeMapPaths.get(root)!
}

async function searchRouteWithRipgrep(routeName: string, targets: string[], maxResults: number): Promise<string[]> {
  if (!sourceRoot() || !targets.length) return []
  try {
    const output = await runFile('rg', [
      '-n', '-F', '--no-heading', '--color', 'never',
      '--max-count', String(maxResults),
      '--max-filesize', '2M',
      '--iglob', '!**/graphify-out/**',
      '--glob', '!node_modules/**',
      '--glob', '!target/**',
      routeName,
      ...targets,
    ], { cwd: sourceRoot(), timeout: 8_000, maxBuffer: 512 * 1024 })
    return splitOutputLines(output, maxResults)
  } catch {
    return []
  }
}

async function locateUrl(route: string): Promise<string[]> {
  if (!sourceRoot() || !route) return []
  const routeName = basename(route)
  const routeMaps = await findRouteMaps()
  const mapHits = await searchRouteWithRipgrep(routeName, routeMaps, 20)
  if (mapHits.length) return mapHits
  const preferredRoots = [
    'WebRoot', 'web', 'frontend/src', 'src/main', 'src',
  ].map(path => resolve(sourceRoot(), path))
    .filter(path => existsSync(path) && statSync(path).isDirectory())
    // src/main 已覆盖时不再重复扫描其父级 src。
    .filter((path, index, paths) => !paths.some((other, otherIndex) => otherIndex < index && other.startsWith(path + sep)))
  return searchRouteWithRipgrep(routeName, preferredRoots, 30)
}

async function buildSourceContext(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const question = typeof args.question === 'string' ? args.question.trim() : ''
  if (!question) throw new Error('source_context.question 不能为空')
  const explicitUrl = typeof args.url === 'string' ? args.url : ''
  const route = extractActionUrl(question, explicitUrl)
  const routeHits = await locateUrl(route)
  const structure = readdirSync(sourceRoot(), { withFileTypes: true })
    .filter(entry => !SKIPPED_DIRECTORIES.has(entry.name.toLowerCase()))
    .filter(entry => entry.isDirectory() || ['package.json', 'app.json', 'pages.json', 'pom.xml'].includes(entry.name))
    .slice(0, 20).map(entry => `${entry.name}${entry.isDirectory() ? '/' : ''}`).join('、')
  return textResult([
    '【URL 定位】',
    route || '问题中未识别到 action URL。',
    routeHits.length ? routeHits.join('\n') : '未命中 URL 路由表或源码中的精确路由。',
    '',
    '【有界结构线索】',
    structure || '未发现可用入口或子目录。',
    '可读取入口配置，或在相关子目录直接搜索页面文案和实现。',
    '',
    '【下一步】直接读取相关候选文件核对系统实现，业务语义按需查业务知识；用类名、方法名或 SQL ID 继续定向搜索。',
  ].join('\n'))
}

function searchSource(args: Record<string, unknown>): Record<string, unknown> {
  const query = typeof args.query === 'string' ? args.query : ''
  const requestedPath = typeof args.path === 'string' ? args.path.trim() : ''
  if (!query.trim()) throw new Error('source_search.query 不能为空')
  if (!requestedPath || requestedPath === '.' || requestedPath === './' || requestedPath === '.\\') {
    throw new Error('请指定相关源码文件或子目录；目录未知时可用 source_context 查看候选')
  }
  const target = resolveWithinSourceRoot(requestedPath)
  if (target === sourceRoot()) throw new Error('source_search 禁止源码根目录扫描')
  const maxResults = clampInteger(args.maxResults, 80, 1, 200)
  const { results, scannedFiles } = findTextMatches(target, query, args.caseSensitive === true, maxResults)

  const suffix = scannedFiles >= MAX_SCANNED_FILES ? `\n已达到扫描上限 ${MAX_SCANNED_FILES} 个文件，请缩小 path。` : ''
  return textResult((results.join('\n') || '未找到匹配内容。') + suffix)
}

function readSource(args: Record<string, unknown>): Record<string, unknown> {
  const requestedPath = typeof args.path === 'string' ? args.path : ''
  if (!requestedPath.trim()) throw new Error('source_read.path 不能为空')
  const target = resolveWithinSourceRoot(requestedPath)
  const stat = statSync(target)
  if (!stat.isFile()) throw new Error('source_read.path 必须是文件')
  if (!isSourceFile(target)) throw new Error('仅允许读取源码或文本配置文件')
  if (stat.size > MAX_SOURCE_FILE_BYTES) throw new Error('源码文件超过2 MiB；若是本会话上传附件，请使用read_consult_attachment，附件读取上限由管理员动态配置')
  const lines = decodeSourceFile(target).split(/\r?\n/)
  const startLine = clampInteger(args.startLine, 1, 1, Math.max(1, lines.length))
  const requestedEnd = clampInteger(args.endLine, startLine + 399, startLine, Math.max(startLine, lines.length))
  const endLine = Math.min(requestedEnd, startLine + 799, lines.length)
  const content = lines.slice(startLine - 1, endLine)
    .map((line, index) => `${startLine + index}: ${line}`)
    .join('\n')
  return textResult(`${relative(sourceRoot()!, target)}:${startLine}-${endLine}\n${content}`)
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' && Number.isInteger(value) ? value : fallback
  return Math.min(max, Math.max(min, parsed))
}

function send(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + '\n')
}

function ok(id: JsonRpcRequest['id'], result: unknown): void {
  send({ jsonrpc: '2.0', id, result })
}

function fail(id: JsonRpcRequest['id'], code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    if (name === 'source_projects') return textResult(JSON.stringify(await callSourceProjects(args, {
      apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID, token: process.env.CONSULT_RESOURCE_TOKEN,
    })))
    if (name === 'read_consult_history') return await readConsultHistory(args, {
      apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID, token: process.env.CONSULT_RESOURCE_TOKEN,
    })
    if (name === 'read_consult_attachment') return await readConsultAttachment(args, {
      apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID, token: process.env.CONSULT_RESOURCE_TOKEN,
    })
    if (['generate_consult_document', 'design_consult_document', 'preview_consult_document'].includes(name)) {
      return await callConsultDocumentTool(name, args, {
        apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID, token: process.env.CONSULT_RESOURCE_TOKEN,
      })
    }
    if (name === 'consult_web') return await callConsultWeb(args, { apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID, token: process.env.CONSULT_RESOURCE_TOKEN })
    if (name === 'consult_erp_logs') {
      const session = process.env.TOOLBOX_SESSION_ID
      const token = process.env.CONSULT_RESOURCE_TOKEN
      if (!session || !externalSource || !token || !API_BASE) return textResult('ERP 日志仅支持已授权的 SDK 咨询', true)
      const response = await fetch(`${API_BASE}/api/fore-consult/resources/sessions/${encodeURIComponent(session)}/erp-logs`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Consult-Resource-Token': token },
        body: JSON.stringify({ date: args.date, keyword: args.keyword }), signal: AbortSignal.timeout(20_000),
      })
      return textResult((await response.text()).slice(0, 16_000), !response.ok)
    }
    if (name === 'consult_resources' || name === 'consult_resource_query') {
      const session = process.env.TOOLBOX_SESSION_ID
      if (!session || !API_BASE) return textResult('咨询资源会话上下文未配置', true)
      const query = name === 'consult_resource_query'
      const sql = typeof args.sql === 'string' ? args.sql : ''
      if (query) {
        const violation = validateReadonlySql(sql)
        if (violation) return textResult(violation, true)
      }
      const response = await fetch(`${API_BASE}/api/fore-consult/resources/sessions/${encodeURIComponent(session)}${query ? '/query' : ''}`, {
        method: query ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json',
          'X-Consult-Resource-Token': process.env.CONSULT_RESOURCE_TOKEN ?? '' },
        ...(query ? { body: JSON.stringify({ bindingId: args.bindingId, sql }) } : {}),
        signal: AbortSignal.timeout(20_000),
      })
      return textResult((await response.text()).slice(0, 200_000), !response.ok)
    }
    if (name === 'knowledge_query') return textResult(JSON.stringify(await queryKnowledge(args, sourceRoot(), async path => {
      const scope = await sourceRouting({ apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID,
        token: process.env.CONSULT_RESOURCE_TOKEN }, undefined, { project: args.project, path })
      if (scope) {
        const project = scope.projects.find(candidate => candidate.id === (args.project ?? scope.focusedProject))
        if (!project || resolveSourceRoot(project.path) !== sourceRoot()) throw new Error('项目范围已变化，请重新读取候选')
      }
    })))
    if (name === 'source_context') return buildSourceContext(args)
    if (name === 'source_search') return searchSource(args)
    if (name === 'source_read') return readSource(args)
    if (name === 'source_git_history') {
      const path = typeof args.path === 'string' ? args.path : ''
      const target = resolveWithinSourceRoot(path)
      if (!isSourceFile(target)) throw new Error('仅允许查询已定位源码或文本配置文件的历史')
      return textResult(JSON.stringify(await queryConsultGitHistory(sourceRoot()!, args)))
    }
    if (name === 'erp_standby_schema_search') return standbySchemaSearch(args)
    if (name === 'erp_standby_validate_sql') return validateStandbySql(args)
  } catch (error) {
    return textResult(error instanceof Error ? error.message : String(error), true)
  }
  return textResult('该工具不可用；数据库请使用已装配的consult_resources与consult_resource_query，不能回退旧连接', true)
}

const configuredToolNames: unknown = process.env.CONSULT_ENABLED_TOOLS == null
  ? undefined : JSON.parse(process.env.CONSULT_ENABLED_TOOLS)
if (configuredToolNames !== undefined && (!Array.isArray(configuredToolNames)
  || configuredToolNames.some(value => typeof value !== 'string'))) throw new Error('Invalid CONSULT_ENABLED_TOOLS')
const enabledToolNames = configuredToolNames === undefined ? undefined : new Set(configuredToolNames as string[])

async function handle(message: JsonRpcRequest): Promise<void> {
  const id = message.id
  switch (message.method) {
    case 'initialize':
      ok(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'consult-readonly', version: '1.0.0' },
      })
      return
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return
    case 'ping':
      ok(id, {})
      return
    case 'tools/list':
      ok(id, { tools: enabledToolNames ? tools.filter(tool => enabledToolNames.has(tool.name)) : tools })
      return
    case 'tools/call': {
      const params = message.params ?? {}
      const name = typeof params.name === 'string' ? params.name : ''
      if (!tools.some(tool => tool.name === name) || (enabledToolNames && !enabledToolNames.has(name))) {
        ok(id, { isError: true, content: [{ type: 'text', text: `当前流程未装配工具：${name}` }] })
        return
      }
      const args = params.arguments && typeof params.arguments === 'object'
        ? params.arguments as Record<string, unknown>
        : {}
      if (externalSource && ((name === 'source_projects' && args.action != null && args.action !== 'list')
        || (name === 'knowledge_query' && args.source === 'topology'))) {
        ok(id, textResult('当前咨询只读取已授权项目的源码和知识', true))
        return
      }
      if ((['source_context', 'source_search', 'source_read', 'source_git_history'].includes(name) || (name === 'knowledge_query' && args.source !== 'topology'))) {
        try {
          const scope = await sourceRouting({ apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID,
            token: process.env.CONSULT_RESOURCE_TOKEN }, undefined, { project: args.project })
          if (scope) {
            const project = scope.projects.find(project => project.id === (args.project ?? scope.focusedProject))
            if (!project) throw new Error('请先调用 source_projects，并为本次源码查询指定可用候选 project')
            const context = { apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID, token: process.env.CONSULT_RESOURCE_TOKEN }
            const sync = externalSource ? undefined : await synchronizeConsultSource(context, project.id)
            const verified = await sourceRouting(context, undefined, { project: project.id, path: args.path })
            if (verified?.projects.find(candidate => candidate.id === project.id)?.path !== project.path) {
              throw new Error('同步期间项目范围已变化，请重新获取候选，不读取旧目录')
            }
            const root = resolveSourceRoot(project.path)
            if (!root) throw new Error('候选源码目录当前不可用')
            const result = await sourceRootScope.run(root, () => callTool(name, args))
            ok(id, { ...result, content: [
              { type: 'text', text: `来源项目：${project.label}（${project.id}）；归属需结合调用证据核对。` },
              ...(sync ? [{ type: 'text', text: `源码同步检查（检查时版本，非生产部署版本）：${JSON.stringify(sync)}。` }] : []),
              ...result.content as unknown[],
            ] })
            return
          }
          if (externalSource) throw new Error('咨询分析源码授权不可用')
          if (args.project != null) throw new Error('旧咨询不接受额外项目，请新建自动识别咨询')
          const context = { apiBase: API_BASE, session: process.env.TOOLBOX_SESSION_ID, token: process.env.CONSULT_RESOURCE_TOKEN }
          const sync = await synchronizeConsultSource(context)
          await sourceRouting(context, undefined, { path: args.path })
          const result = await callTool(name, args)
          ok(id, { ...result, content: [
            ...(sync ? [{ type: 'text', text: `源码同步检查（检查时版本，非生产部署版本）：${JSON.stringify(sync)}。` }] : []),
            ...result.content as unknown[],
          ] })
          return
        } catch (error) {
          ok(id, textResult(error instanceof Error ? error.message : String(error), true)); return
        }
      }
      ok(id, await callTool(name, args))
      return
    }
    default:
      if (id != null) fail(id, -32601, `Method not found: ${message.method ?? ''}`)
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', line => {
  if (!line.trim()) return
  try {
    const message = JSON.parse(line) as JsonRpcRequest
    void handle(message).catch(error => fail(message.id, -32603, error instanceof Error ? error.message : String(error)))
  } catch {
    fail(null, -32700, 'Parse error')
  }
})
