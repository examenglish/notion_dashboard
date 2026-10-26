/**
 * academy-sso OIDC 클라이언트 (의존성 없음, WebCrypto + fetch). Node 18+, Next.js(Node/Edge), Vercel Functions에서 동작한다.
 * 원본: academy-sso/client/ssoClient.ts — 각 앱에 그대로 복사해 쓴다. 고칠 때는 원본을 고치고 다시 복사한다.
 *
 * 흐름: startLogin() → (앱이 pending 값을 짧은 httpOnly 쿠키에 저장) → IdP 로그인 → 콜백에서 completeLogin()
 *       IdP back-channel logout → verifyLogoutToken() → 앱이 sub/sid 세션을 끊는다.
 */

export interface SsoConfig {
  issuer: string
  clientId: string
  clientSecret: string
  redirectUri: string
  postLogoutRedirectUri?: string
}

export interface SsoBranch {
  code: string
  name: string
  roles: string[]
}

export interface SsoIdentity {
  sub: string
  sid?: string
  name: string
  loginId: string
  academy: { id: string; code: string; name: string }
  branches: SsoBranch[]
  /** 이 앱에 연결된 기존 계정 id (IdP external_links) */
  appUserId: string
  idToken: string
}

export interface SsoPending {
  state: string
  nonce: string
  verifier: string
  returnTo: string
}

interface JwtClaims {
  iss?: string
  aud?: string | string[]
  iat?: number
  exp?: number
  nonce?: string
  sub?: string
  sid?: string
  jti?: string
  events?: Record<string, unknown>
  name?: string
  preferred_username?: string
  academy?: SsoIdentity['academy']
  branches?: SsoBranch[]
  app_user_id?: string | null
}

interface Metadata {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  end_session_endpoint?: string
}

const CLOCK_SKEW_S = 60
const CACHE_MS = 60 * 60_000
const metadataCache = new Map<string, { at: number; value: Metadata }>()
const jwksCache = new Map<string, { at: number; keys: JsonWebKey[] }>()

const encoder = new TextEncoder()

function base64url(bytes: Uint8Array) {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64url(value: string) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4)
  const binary = atob(padded)
  return Uint8Array.from(binary, (c) => c.charCodeAt(0))
}

function randomToken(bytes = 32) {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)))
}

async function discover(issuer: string): Promise<Metadata> {
  const cached = metadataCache.get(issuer)
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value
  const response = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`SSO discovery failed: ${response.status}`)
  const value = await response.json() as Metadata
  if (value.issuer !== issuer) throw new Error('SSO issuer mismatch')
  metadataCache.set(issuer, { at: Date.now(), value })
  return value
}

async function signingKey(issuer: string, kid: string | undefined) {
  const { jwks_uri } = await discover(issuer)
  for (const refresh of [false, true]) {
    const cached = jwksCache.get(jwks_uri)
    if (refresh || !cached || Date.now() - cached.at > CACHE_MS) {
      const response = await fetch(jwks_uri, { cache: 'no-store' })
      if (!response.ok) throw new Error(`SSO JWKS fetch failed: ${response.status}`)
      jwksCache.set(jwks_uri, { at: Date.now(), keys: ((await response.json()) as { keys: JsonWebKey[] }).keys })
    }
    const key = jwksCache.get(jwks_uri)!.keys.find((k: JsonWebKey & { kid?: string }) => k.kty === 'RSA' && (!kid || k.kid === kid))
    if (key) return crypto.subtle.importKey('jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  }
  throw new Error('SSO signing key not found')
}

/** RS256 서명과 iss/aud/exp를 확인하고 payload를 돌려준다. */
async function verifyJwt(config: SsoConfig, token: string): Promise<JwtClaims & { iat: number }> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('malformed token')
  const header = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0])))
  if (header.alg !== 'RS256') throw new Error('unexpected token alg')
  const key = await signingKey(config.issuer, header.kid)
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64url(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`))
  if (!valid) throw new Error('bad token signature')
  const payload = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1]))) as JwtClaims
  const now = Math.floor(Date.now() / 1000)
  if (payload.iss !== config.issuer) throw new Error('token issuer mismatch')
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audience.includes(config.clientId)) throw new Error('token audience mismatch')
  if (typeof payload.iat !== 'number' || payload.iat > now + CLOCK_SKEW_S) throw new Error('token issued in the future')
  if (payload.exp !== undefined && (typeof payload.exp !== 'number' || payload.exp < now - CLOCK_SKEW_S)) throw new Error('token expired')
  return payload as JwtClaims & { iat: number }
}

/** 앱 안의 이동만 허용한다(열린 리다이렉트 방지). */
export function safeReturnTo(value: unknown, fallback = '/') {
  const text = typeof value === 'string' ? value : ''
  return text.startsWith('/') && !text.startsWith('//') && !text.startsWith('/\\') ? text : fallback
}

export async function startLogin(config: SsoConfig, returnTo = '/'): Promise<{ url: string; pending: SsoPending }> {
  const metadata = await discover(config.issuer)
  const pending: SsoPending = { state: randomToken(), nonce: randomToken(), verifier: randomToken(48), returnTo: safeReturnTo(returnTo) }
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(pending.verifier))))
  const url = new URL(metadata.authorization_endpoint)
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    scope: 'openid profile academy',
    redirect_uri: config.redirectUri,
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()
  return { url: url.toString(), pending }
}

export function encodePending(pending: SsoPending) {
  return base64url(encoder.encode(JSON.stringify(pending)))
}

export function decodePending(value: string | undefined | null): SsoPending | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64url(value)))
    return typeof parsed?.state === 'string' && typeof parsed.nonce === 'string' && typeof parsed.verifier === 'string'
      ? { ...parsed, returnTo: safeReturnTo(parsed.returnTo) }
      : null
  } catch {
    return null
  }
}

/** 콜백 쿼리(code, state)와 저장해 둔 pending으로 로그인을 끝낸다. 실패하면 throw. */
export async function completeLogin(config: SsoConfig, query: URLSearchParams, pending: SsoPending | null): Promise<SsoIdentity> {
  if (query.get('error')) throw new Error(`SSO error: ${query.get('error')}`)
  const code = query.get('code')
  if (!pending || !code || query.get('state') !== pending.state) throw new Error('SSO state mismatch')
  const metadata = await discover(config.issuer)
  const response = await fetch(metadata.token_endpoint, {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`,
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, code_verifier: pending.verifier }),
  })
  if (!response.ok) throw new Error(`SSO token exchange failed: ${response.status}`)
  const tokens = await response.json() as { id_token?: string }
  if (!tokens.id_token) throw new Error('SSO id_token missing')
  const claims = await verifyJwt(config, tokens.id_token)
  if (claims.nonce !== pending.nonce) throw new Error('SSO nonce mismatch')
  if (typeof claims.exp !== 'number') throw new Error('SSO id_token without exp')
  if (!claims.app_user_id) throw new Error('SSO account is not linked to this app')
  if (!claims.sub || !claims.academy) throw new Error('SSO id_token missing sub or academy')
  return {
    sub: claims.sub,
    sid: claims.sid,
    name: claims.name ?? '',
    loginId: claims.preferred_username ?? '',
    academy: claims.academy,
    branches: claims.branches ?? [],
    appUserId: String(claims.app_user_id),
    idToken: tokens.id_token,
  }
}

const LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout'

/** IdP가 보낸 back-channel logout_token을 검증한다. 돌려준 sub/sid의 앱 세션을 끊으면 된다. */
export async function verifyLogoutToken(config: SsoConfig, token: string): Promise<{ sub?: string; sid?: string; jti?: string }> {
  const claims = await verifyJwt(config, token)
  if (!claims.events || typeof claims.events[LOGOUT_EVENT] !== 'object') throw new Error('not a logout token')
  if ('nonce' in claims) throw new Error('logout token must not have nonce')
  if (Math.floor(Date.now() / 1000) - claims.iat > 300 + CLOCK_SKEW_S) throw new Error('logout token too old')
  if (!claims.sub && !claims.sid) throw new Error('logout token needs sub or sid')
  return { sub: claims.sub, sid: claims.sid, jti: claims.jti }
}

/** IdP 세션까지 끝내는(모든 앱 로그아웃) 주소. 앱 세션을 먼저 지운 뒤 이 주소로 보낸다. */
export async function logoutUrl(config: SsoConfig, idTokenHint?: string) {
  const { end_session_endpoint } = await discover(config.issuer)
  if (!end_session_endpoint) throw new Error('SSO end_session_endpoint missing')
  const url = new URL(end_session_endpoint)
  url.searchParams.set('client_id', config.clientId)
  if (config.postLogoutRedirectUri) url.searchParams.set('post_logout_redirect_uri', config.postLogoutRedirectUri)
  if (idTokenHint) url.searchParams.set('id_token_hint', idTokenHint)
  return url.toString()
}

/** 환경변수에서 설정을 읽는다. 하나라도 비어 있으면 null(= 통합 로그인 꺼짐, 기존 로그인만). */
export function ssoConfigFromEnv(env: Record<string, string | undefined>, origin?: string): SsoConfig | null {
  const issuer = env.SSO_ISSUER
  const clientId = env.SSO_CLIENT_ID
  const clientSecret = env.SSO_CLIENT_SECRET
  const base = env.SSO_APP_ORIGIN ?? origin
  if (!issuer || !clientId || !clientSecret || !base) return null
  return {
    issuer,
    clientId,
    clientSecret,
    redirectUri: env.SSO_REDIRECT_URI ?? `${base.replace(/\/$/, '')}${env.SSO_CALLBACK_PATH ?? '/api/sso/callback'}`,
    ...(env.SSO_POST_LOGOUT_REDIRECT_URI ? { postLogoutRedirectUri: env.SSO_POST_LOGOUT_REDIRECT_URI } : {}),
  }
}
