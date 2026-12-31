import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CodeBuddyCredential } from './auth.ts'
import { parseCliCatalog, type CodeBuddyChatResult, type CodeBuddyUpstreamClient, type CodeBuddyUpstreamModel } from './upstream.ts'

// CLI LocalStorage's entry for cloud_product_config_cache. The account-scoped
// records contain both userId and enterpriseId. Never guess based on file age.
export const PRODUCT_CACHE = 'entry_d43e96994f944cfb77961c2ea7d04605.info'
const LOCAL = 'custom-local:'
const cliHome = () => join(homedir(), '.codebuddy')
type Row = Record<string, unknown>
function row(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    // Missing CLI or a concurrent cache rewrite. Do not log configuration contents.
    return undefined
  }
}

async function cachedCatalog(credential: CodeBuddyCredential, home: string) {
  if (!credential.uid) return
  const entries = await readJson(join(home, 'local_storage', PRODUCT_CACHE))
  if (!Array.isArray(entries)) return
  let newest: Row | undefined
  let timestamp = -1
  for (const item of entries) {
    if (!row(item) || item.userId !== credential.uid || !row(item.data)) continue
    if ((item.data.enterpriseId ?? '') !== (credential.enterpriseId ?? '')) continue
    const ts = typeof item.ts === 'number' ? item.ts : 0
    if (ts >= timestamp) {
      newest = item.data
      timestamp = ts
    }
  }
  if (!newest) return
  try {
    return parseCliCatalog(newest)
  } catch {
    return undefined
  }
}

function endpoint(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.username || url.password || url.hash) return
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return
  const path = url.pathname.replace(/\/+$/, '')
  if (path === '' || path.endsWith('/v1')) url.pathname = (path || '/v1') + '/chat/completions'
  else if (!path.endsWith('/chat/completions')) return
  return url
}

function limit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

async function customEntries(home: string) {
  const document = await readJson(join(home, 'models.json'))
  const entries = new Map<string, Row>()
  if (!row(document) || !Array.isArray(document.models)) return entries
  for (const entry of document.models) {
    if (!row(entry) || typeof entry.id !== 'string' || !entry.id.trim() || !endpoint(entry.url)) continue
    entries.set(LOCAL + entry.id, entry)
  }
  return entries
}

/** Keep credentials, request headers and endpoint URLs out of every model descriptor. */
export async function loadCliModels(
  credential: CodeBuddyCredential,
  client: Pick<CodeBuddyUpstreamClient, 'fetchModels'>,
  home = cliHome(),
): Promise<readonly CodeBuddyUpstreamModel[]> {
  const cloud = await cachedCatalog(credential, home) ?? await client.fetchModels(credential)
  const models = [...cloud]
  for (const [id, entry] of await customEntries(home)) {
    models.push({
      id,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : id.slice(LOCAL.length),
      contextWindow: limit(entry.maxInputTokens, 128_000),
      maxTokens: limit(entry.maxOutputTokens, 4096),
      supportsImages: entry.supportsImages === true,
      reasoning: { supports: entry.supportsReasoning === true, onlyReasoning: false, canDisableThinking: true },
      billing: { free: false, badges: ['自定义'] },
    })
  }
  return models
}

/** Route only explicitly selected custom models. No login headers, redirects or cloud fallback. */
export async function customChat(
  body: Row, signal: AbortSignal, home = cliHome(),
): Promise<CodeBuddyChatResult> {
  const id = body.model
  const entry = typeof id === 'string' ? (await customEntries(home)).get(id) : undefined
  const url = endpoint(entry?.url)
  if (!entry || !url) return { ok: false, status: 400, kind: 'client', message: 'Custom model unavailable. Refresh the CLI catalog.' }
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' }
  if (typeof entry.apiKey === 'string' && entry.apiKey) headers.Authorization = 'Bearer ' + entry.apiKey
  try {
    const response = await fetch(url, {
      method: 'POST', headers, signal, redirect: 'error',
      body: JSON.stringify({ ...body, model: entry.id, stream: true }),
    })
    if (response.ok && response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
      return { ok: true, response }
    }
    await response.body?.cancel()
    return { ok: false, status: response.status, kind: 'client', message: 'Custom model did not return a chat stream.' }
  } catch {
    return { ok: false, status: 502, kind: 'server', message: 'Custom model connection failed.' }
  }
}

export function customRequest(raw: string): Row | undefined {
  const body: unknown = JSON.parse(raw)
  return row(body) && typeof body.model === 'string' && body.model.startsWith(LOCAL) ? body : undefined
}
