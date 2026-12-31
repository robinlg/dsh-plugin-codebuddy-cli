import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadCliModels, customChat, customRequest, PRODUCT_CACHE } from '../src/cli-models.ts'
import { prepareChatBody } from '../src/upstream.ts'
import type { CodeBuddyCredential } from '../src/auth.ts'

const credential: CodeBuddyCredential = {
  uid: 'one', enterpriseId: 'team', domain: '', accessToken: 'auth', refreshToken: '', expiresAtMs: 0, source: 'cli',
}
const model = {
  id: 'example', credits: 'x0.00 credits', maxInputTokens: 1_000_000, maxOutputTokens: 2048,
  contextWindow: { defaultLength: 272_000 }, supportsReasoning: true,
  reasoning: { defaultEffort: 'high', supportedEfforts: ['low', 'high'] },
}
const cache = { ts: 10, userId: 'one', data: {
  enterpriseId: 'team', agents: [{ name: 'cli', models: ['example', 'hidden', 'example'] }],
  models: [model, { ...model, id: 'hidden', disabled: true }, { ...model, id: 'other' }],
} }
const custom = { id: 'user/example', name: 'Example', url: 'https://example.invalid/v1', apiKey: 'test-only' }
let home: string
let file: string
const client = { fetchModels: vi.fn(async () => []) }

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cli-catalog-'))
  await mkdir(join(home, 'local_storage'))
  file = join(home, 'local_storage', PRODUCT_CACHE)
  client.fetchModels.mockClear()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(home, { recursive: true, force: true })
})

describe('CLI model sync', () => {
  it('reads only the current account and CLI agent, keeps default length and reasoning', async () => {
    await writeFile(file, JSON.stringify([cache, { ...cache, ts: 20, userId: 'other', data: {} }]))
    const models = await loadCliModels(credential, client, home)
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ id: 'example', contextWindow: 272_000,
      billing: { free: true }, reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' } })
    expect(client.fetchModels).not.toHaveBeenCalled()
    await writeFile(file, JSON.stringify([{ ...cache, data: { ...cache.data, agents: [] } }]))
    await loadCliModels(credential, client, home)
    expect(client.fetchModels).toHaveBeenCalledOnce()
  })

  it('falls back on missing, malformed, other-account or other-enterprise records', async () => {
    await loadCliModels(credential, client, home)
    await writeFile(file, '[')
    await loadCliModels(credential, client, home)
    await writeFile(file, JSON.stringify([cache]))
    await loadCliModels({ ...credential, enterpriseId: 'other' }, client, home)
    await loadCliModels({ ...credential, uid: 'other' }, client, home)
    expect(client.fetchModels).toHaveBeenCalledTimes(4)
  })

  it('does not publish secrets and routes only configured local models with their own headers', async () => {
    await writeFile(join(home, 'models.json'), JSON.stringify({ models: [
      custom, { ...custom, id: 'reject', url: 'http://example.invalid/v1' },
    ] }))
    const list = await loadCliModels(credential, client, home)
    expect(list.map(m => m.id)).toEqual(['custom-local:user/example'])
    expect(JSON.stringify(list)).not.toMatch(/test-only|example\.invalid|apiKey/)
    const fetchMock = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetchMock)
    const signal = new AbortController().signal
    expect(customRequest('{"model":"example"}')).toBeUndefined()
    const body = customRequest('{"model":"custom-local:user/example","messages":[]}')!
    expect((await customChat(body, signal, home)).ok).toBe(true)
    const [url, options] = fetchMock.mock.calls[0]!
    expect(url.href).toBe('https://example.invalid/v1/chat/completions')
    expect(options.redirect).toBe('error')
    expect(options.headers).toEqual({ Authorization: 'Bearer test-only', 'Content-Type': 'application/json', Accept: 'text/event-stream' })
    expect(JSON.parse(String(options.body))).toMatchObject({ model: custom.id, stream: true })
    await writeFile(join(home, 'models.json'), '{}')
    expect((await customChat(body, signal, home)).ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('supplies a missing Claude system message without changing explicit prompts or token caps', () => {
    const user = { role: 'user', content: 'OK' }
    const system = { role: 'system', content: 'Keep me' }
    const prep = (messages: unknown[]) => JSON.parse(prepareChatBody(JSON.stringify({
      model: 'claude-sonnet-5', max_tokens: 512, messages,
    })))
    expect(prep([user])).toMatchObject({ max_tokens: 512, messages: [{ role: 'system' }, user] })
    expect(prep([system, user]).messages).toEqual([system, user])
  })
})
