import { afterEach, expect, it, vi } from 'vitest'
import { CodeBuddyUpstreamClient, inlineRemoteImages } from '../src/upstream.ts'
import { startOAuthLogin, pollOAuthLogin } from '../src/oauth.ts'
import type { CodeBuddyCredential } from '../src/auth.ts'

const account: CodeBuddyCredential = {
  uid: 'demo-user', enterpriseId: 'demo-team', accessToken: 'sample-access', refreshToken: 'sample-refresh',
  domain: 'www.codebuddy.cn', expiresAtMs: 0, source: 'cli',
}
const identity = { ideType: 'cli', ideName: 'cli', ideVersion: 'test', productVersion: 'test' } as const
afterEach(() => vi.unstubAllGlobals())

it('keeps refresh credentials on the refresh endpoint and refuses API redirects', async () => {
  const calls: { url: URL, options: RequestInit }[] = []
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    calls.push({ url: new URL(url), options })
    return Response.json({ code: 40001, msg: account.refreshToken }, { status: 400 })
  })
  const client = new CodeBuddyUpstreamClient()
  const result = await client.chatStream(account, '{"messages":[]}')
  expect(result).toMatchObject({ ok: false, message: 'request failed (code 40001)' })
  await expect(client.refreshToken(account)).rejects.toThrow(/code 40001\)/)
  await expect(client.fetchCredits(account)).rejects.toThrow(/code 40001\)/)
  await expect(client.fetchModels(account)).rejects.toThrow(/code 40001\)/)
  await client.checkIn(account)
  await client.fetchUsage(account)
  await expect(startOAuthLogin(identity)).rejects.toThrow(/code 40001\)/)
  await pollOAuthLogin('sample', identity)
  expect(calls).toHaveLength(8)
  for (const {url, options} of calls) {
    expect(['https://copilot.tencent.com', 'https://www.codebuddy.cn']).toContain(url.origin)
    expect(options.redirect).toBe('error')
    const refresh = url.pathname.endsWith('/token/refresh')
    expect(JSON.stringify(options).includes(account.refreshToken)).toBe(refresh)
    expect(new Headers(options.headers).has('X-Refresh-Token')).toBe(refresh)
  }
})

it('never copies malformed authentication responses into error details', async () => {
  vi.stubGlobal('fetch', async () => new Response('invalid: ' + account.accessToken, { status: 502 }))
  const client = new CodeBuddyUpstreamClient()
  await expect(client.refreshToken(account)).rejects.toThrow(/^codebuddy upstream returned non-JSON \(http 502\)$/)
  await expect(startOAuthLogin(identity)).rejects.toThrow(/^codebuddy oauth returned non-JSON \(http 502\)$/)
})

it('does not attach account headers to images or request a URL with embedded credentials', async () => {
  const request = vi.fn(async (_url: string | URL | Request, _options?: RequestInit) => new Response(''))
  const content = ['https://example.invalid/a', 'https://user:password@example.invalid/b']
    .map(url => ({ type: 'image_url', image_url: { url } }))
  const result = await inlineRemoteImages(JSON.stringify({messages: [{role: 'user', content}]}), request)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'error' })
  expect(request.mock.calls[0]?.[1]?.headers).toBeUndefined()
  expect(result).not.toContain('password')
})
