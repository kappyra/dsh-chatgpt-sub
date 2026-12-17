// dsh-chatgpt-sub — Sign in with ChatGPT (SIWC) protocol implementation
//
// Node standard library only, so it can be evaluated on its own in tests:
//   OAuth (PKCE + dynamic registration + host id), token refresh/revocation, ID token verification,
//   /v1/models parsing, Responses request body normalization (tool namespace, disabled fields).
//
// Design constraints (from the official documentation https://developers.openai.com/siwc/token-sharing-open-source):
//   - the first authorization uses client_id=dynamic_agent_client, and the callback yields the issued oaiapp_…;
//   - every installation must have a stable ext_agent_host_id (urn:uuid:…);
//   - the callback must be http://127.0.0.1:<port>/auth/callback, localhost is not allowed;
//   - inference goes through https://api.openai.com/v1/responses with store:false + stream:true;
//   - tools must be placed in a namespace, or provided through additional_tools input items;
//   - system messages must be turned into developer messages.

import { classifyHttpFailure, classifyNetworkError } from './network.js'
import { constantTimeEqual } from './security.js'

export const AUTH_ORIGIN = 'https://auth.openai.com'
export const AUTHORIZE_URL = AUTH_ORIGIN + '/api/accounts/authorize'
export const TOKEN_URL = AUTH_ORIGIN + '/api/accounts/oauth/token'
export const OIDC_URL = AUTH_ORIGIN + '/.well-known/openid-configuration'
export const DEFAULT_JWKS_URL = AUTH_ORIGIN + '/.well-known/jwks.json'
export const DEFAULT_REVOKE_URL = AUTH_ORIGIN + '/api/accounts/oauth/revoke'
export const API_ORIGIN = 'https://api.openai.com/v1'
export const RESOURCE = API_ORIGIN
export const DYNAMIC_CLIENT_ID = 'dynamic_agent_client'
export const CALLBACK_PATH = '/auth/callback'
export const APP_NAME_HINT = 'DSH ChatGPT 订阅'
export const PLAN_USAGE_SCOPE = 'chatgpt.tokens.use.direct'
export const OAUTH_SCOPE = 'openid profile email offline_access resource.invoke ' + PLAN_USAGE_SCOPE

// Whitelist of top-level fields accepted by Responses. Anything not listed here is never sent:
// SIWC answers subscription_sharing_unsupported_capability for max_output_tokens / temperature / top_p /
// truncation / metadata / prompt_cache_retention and the like.
const RESPONSES_ALLOWED_KEYS = [
  'model', 'input', 'instructions', 'tools', 'tool_choice',
  'parallel_tool_calls', 'reasoning', 'stream', 'store', 'prompt_cache_key',
]

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

// ---------- PKCE / state / nonce ----------

export function createPkcePair(randomBytes, createHash) {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier: verifier, challenge: challenge }
}

export function newState(randomBytes) {
  return randomBytes(24).toString('base64url')
}

// ---------- Authorize URL ----------

export function buildAuthorizeUrl(input) {
  const opts = isObject(input) ? input : {}
  const url = new URL(AUTHORIZE_URL)
  url.searchParams.set('client_id', opts.clientId || DYNAMIC_CLIENT_ID)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', opts.redirectUri)
  url.searchParams.set('scope', OAUTH_SCOPE)
  url.searchParams.set('resource', RESOURCE)
  url.searchParams.set('state', opts.state)
  url.searchParams.set('nonce', opts.nonce)
  url.searchParams.set('code_challenge', opts.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (isNonEmptyString(opts.hostId)) url.searchParams.set('ext_agent_host_id', opts.hostId)
  // agent_name_hint only appears on the first dynamic registration; omit it when re-authorizing with an issued client_id.
  if (opts.clientId === DYNAMIC_CLIENT_ID && isNonEmptyString(opts.agentNameHint)) {
    url.searchParams.set('agent_name_hint', opts.agentNameHint)
  }
  if (isNonEmptyString(opts.idTokenHint)) url.searchParams.set('id_token_hint', opts.idTokenHint)
  if (isNonEmptyString(opts.loginHint)) url.searchParams.set('login_hint', opts.loginHint)
  return url.toString()
}

// Callback parameter parsing: only code/state/client_id/error/scope/error_description are accepted.
export function parseCallbackParams(input) {
  if (!isObject(input)) return { error: null, code: null, state: null, clientId: null }
  return {
    error: isNonEmptyString(input.error) ? input.error : null,
    code: isNonEmptyString(input.code) ? input.code : null,
    state: isNonEmptyString(input.state) ? input.state : null,
    clientId: isNonEmptyString(input.client_id) ? input.client_id : null,
    scope: isNonEmptyString(input.scope) ? input.scope : null,
  }
}

// ---------- Token endpoint ----------

function formBody(fields) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  return params.toString()
}

// Network failures do not throw: the caller must be able to tell "cannot connect" from "the server returned 4xx/5xx",
// so failures become a return value (failure) here and the caller decides the error code.
async function postForm(url, fields, signal, fetchImpl) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  let response
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: formBody(fields),
      signal: signal || AbortSignal.timeout(20000),
    })
  } catch (err) {
    return { status: null, ok: false, body: null, text: '', failure: classifyNetworkError(err) }
  }
  const text = await response.text().catch(function () { return '' })
  let body = null
  try { body = text.length > 0 ? JSON.parse(text) : null } catch (err) { body = null }
  return { status: response.status, ok: response.ok, body: body, text: text, failure: null }
}

// Exchange the authorization code for a token: client_id must be the oaiapp_… issued in the callback; there is no client secret.
export async function exchangeAuthorizationCode(input, signal, fetchImpl) {
  const result = await postForm(TOKEN_URL, {
    grant_type: 'authorization_code',
    client_id: input.clientId,
    code: input.code,
    code_verifier: input.verifier,
    redirect_uri: input.redirectUri,
    resource: RESOURCE,
  }, signal, fetchImpl)
  if (!result.ok || !isObject(result.body) || !isNonEmptyString(result.body.access_token)) {
    const failure = result.failure || classifyHttpFailure(result.status, result.body)
    return { ok: false, status: result.status, error: result.body && result.body.error, body: result.body, failure: failure }
  }
  return { ok: true, status: result.status, tokens: parseTokenResponse(result.body) }
}

// Refresh: client_id is the issued oaiapp_… (not dynamic_agent_client), and scope is omitted.
export async function refreshTokens(input, signal, fetchImpl) {
  const result = await postForm(TOKEN_URL, {
    grant_type: 'refresh_token',
    client_id: input.clientId,
    refresh_token: input.refreshToken,
    resource: RESOURCE,
  }, signal, fetchImpl)
  if (!result.ok || !isObject(result.body) || !isNonEmptyString(result.body.access_token)) {
    const failure = result.failure || classifyHttpFailure(result.status, result.body)
    return { ok: false, status: result.status, error: result.body && result.body.error, body: result.body, failure: failure }
  }
  return { ok: true, status: result.status, tokens: parseTokenResponse(result.body) }
}

export function parseTokenResponse(body) {
  const scopes = isNonEmptyString(body.scope) ? body.scope.split(/\s+/).filter(Boolean) : []
  const expiresIn = typeof body.expires_in === 'number' && isFinite(body.expires_in) && body.expires_in > 0
    ? body.expires_in
    : 3600
  return {
    accessToken: body.access_token,
    refreshToken: isNonEmptyString(body.refresh_token) ? body.refresh_token : null,
    idToken: isNonEmptyString(body.id_token) ? body.id_token : null,
    tokenType: isNonEmptyString(body.token_type) ? body.token_type : 'Bearer',
    expiresIn: expiresIn,
    scopes: scopes,
    earliestRefreshAt: parseEarliestRefreshAt(body.earliest_refresh_at),
  }
}

// The earliest_refresh_at format is not defined officially: Unix seconds / milliseconds / ISO are all accepted; ignore it when unrecognized.
export function parseEarliestRefreshAt(value) {
  if (typeof value === 'number' && isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.length > 0) {
    const asNumber = Number(value)
    if (isFinite(asNumber) && asNumber > 0) return asNumber < 1e12 ? asNumber * 1000 : asNumber
    const parsed = Date.parse(value)
    if (isFinite(parsed)) return parsed
  }
  return null
}

// Revoke the refresh token. The endpoint is read from the OIDC configuration, falling back to the official default when unreadable.
export async function revokeRefreshToken(input, signal, fetchImpl) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  let endpoint = DEFAULT_REVOKE_URL
  try {
    const discovery = await doFetch(OIDC_URL, { signal: signal || AbortSignal.timeout(8000) })
    if (discovery.ok) {
      const config = await discovery.json()
      if (isObject(config) && isNonEmptyString(config.revocation_endpoint)) endpoint = config.revocation_endpoint
    }
  } catch (err) { /* fall back to the default endpoint */ }
  try {
    const result = await postForm(endpoint, {
      token: input.refreshToken,
      token_type_hint: 'refresh_token',
      client_id: input.clientId,
    }, signal, fetchImpl)
    return { ok: result.status === 200 || result.status === 204, status: result.status }
  } catch (err) {
    return { ok: false, status: null }
  }
}

// ---------- JWT / ID token verification ----------

export function decodeJwt(token) {
  if (!isNonEmptyString(token)) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (!isObject(header) || !isObject(payload)) return null
    return { header: header, payload: payload, signingInput: parts[0] + '.' + parts[1], signature: parts[2] }
  } catch (err) {
    return null
  }
}

export function decodeJwtPayload(token) {
  const decoded = decodeJwt(token)
  return decoded ? decoded.payload : null
}

export function jwtExpiresAt(token) {
  const payload = decodeJwtPayload(token)
  return payload && typeof payload.exp === 'number' && isFinite(payload.exp) ? payload.exp * 1000 : null
}

// Attach the failure reason to error.failure when throwing: the caller must be able to distinguish "the network is down" from "the signature check failed",
// because the advice given to the user differs completely between the two.
async function fetchJwks(url, signal, fetchImpl) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  let response
  try {
    response = await doFetch(url, { signal: signal || AbortSignal.timeout(10000), headers: { accept: 'application/json' } })
  } catch (err) {
    throw Object.assign(new Error('JWKS request failed: ' + String((err && err.message) || err)), { failure: classifyNetworkError(err) })
  }
  if (!response.ok) {
    throw Object.assign(new Error('JWKS request failed: ' + response.status), { failure: classifyHttpFailure(response.status, null) })
  }
  const body = await response.json()
  return isObject(body) && Array.isArray(body.keys) ? body.keys : []
}

// Verify signature and claims as the official SIWC documentation requires:
// signature against the published JWKS, then iss / aud / azp / exp / iat /
// nonce / sub. Any failure throws, and the caller must not persist credentials.
export async function verifyIdToken(idToken, options, deps) {
  const opts = isObject(options) ? options : {}
  const fetchImpl = deps && typeof deps.fetch === 'function'
    ? deps.fetch
    : (typeof opts.fetch === 'function' ? opts.fetch : undefined)
  const decoded = decodeJwt(idToken)
  if (!decoded) throw new Error('ID token is not a JWT')
  const alg = decoded.header.alg
  if (alg !== 'RS256') throw new Error('ID token algorithm is not RS256')
  const jwksUrl = isNonEmptyString(opts.jwksUrl) ? opts.jwksUrl : DEFAULT_JWKS_URL
  // The key set is fetched over the network: HTTPS is mandatory, with a
  // loopback exception so tests (and local diagnostics) can mock it.
  const jwksTarget = new URL(jwksUrl)
  if (jwksTarget.protocol !== 'https:' && jwksTarget.hostname !== '127.0.0.1' && jwksTarget.hostname !== 'localhost') {
    throw new Error('JWKS URL must use HTTPS')
  }
  const keys = await fetchJwks(jwksUrl, opts.signal, fetchImpl)
  const jwk = keys.find(function (key) {
    return isObject(key) && key.kid === decoded.header.kid && key.kty === 'RSA' &&
      (key.use === undefined || key.use === 'sig') &&
      (key.alg === undefined || key.alg === 'RS256')
  })
  if (!jwk) throw new Error('ID token signing key was not published')
  const crypto = deps && deps.crypto ? deps.crypto : await import('node:crypto')
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' })
  const valid = crypto.verify('RSA-SHA256', Buffer.from(decoded.signingInput), key, Buffer.from(decoded.signature, 'base64url'))
  if (!valid) throw new Error('ID token signature is invalid')
  const claims = decoded.payload
  if (claims.iss !== AUTH_ORIGIN) throw new Error('ID token issuer is invalid')
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (opts.clientId && !audience.includes(opts.clientId)) throw new Error('ID token audience is invalid')
  // OIDC: with multiple audiences the authorized party must name this client.
  if (opts.clientId && isNonEmptyString(claims.azp) && claims.azp !== opts.clientId) throw new Error('ID token authorized party is invalid')
  const now = Date.now()
  if (typeof claims.exp !== 'number' || !isFinite(claims.exp) || claims.exp * 1000 <= now) throw new Error('ID token has expired')
  // A token issued in the future points at a wrong system clock or a forged
  // token; two minutes of skew is the usual allowance.
  if (typeof claims.iat === 'number' && isFinite(claims.iat) && claims.iat * 1000 > now + 120000) throw new Error('ID token was issued in the future')
  if (typeof claims.nbf === 'number' && isFinite(claims.nbf) && claims.nbf * 1000 > now + 120000) throw new Error('ID token is not valid yet')
  if (opts.nonce && !constantTimeEqual(isNonEmptyString(claims.nonce) ? claims.nonce : '', String(opts.nonce))) throw new Error('ID token nonce is invalid')
  if (!isNonEmptyString(claims.sub)) throw new Error('ID token has no subject')
  return claims
}

// Account display info: both email and plan are read from the ID token; null when unavailable, never guessed.
export function accountFromIdToken(idToken) {
  const claims = decodeJwtPayload(idToken)
  if (!claims) return { subject: null, email: null, plan: null, planExpiresAt: null }
  const auth = isObject(claims['https://api.openai.com/auth']) ? claims['https://api.openai.com/auth'] : {}
  const plan = isNonEmptyString(auth.chatgpt_plan_type) ? auth.chatgpt_plan_type
    : isNonEmptyString(claims.chatgpt_plan_type) ? claims.chatgpt_plan_type : null
  const activeUntil = isNonEmptyString(auth.chatgpt_subscription_active_until) ? auth.chatgpt_subscription_active_until
    : isNonEmptyString(claims.chatgpt_subscription_active_until) ? claims.chatgpt_subscription_active_until : null
  let planExpiresAt = null
  if (activeUntil) {
    const parsed = Date.parse(activeUntil)
    if (isFinite(parsed)) planExpiresAt = parsed
  }
  return {
    subject: isNonEmptyString(claims.sub) ? claims.sub : null,
    email: isNonEmptyString(claims.email) ? claims.email : null,
    plan: plan,
    planExpiresAt: planExpiresAt,
  }
}

// Email masking: keep at most the first 2 characters of the local part, keep the domain; never send a full email to the frontend.
export function maskEmail(email) {
  if (!isNonEmptyString(email)) return null
  const at = email.indexOf('@')
  if (at <= 0 || at === email.length - 1) return null
  const local = email.slice(0, at)
  return local.slice(0, local.length > 2 ? 2 : 1) + '•••' + email.slice(at)
}

export function hasPlanUsage(scopes) {
  return Array.isArray(scopes) && scopes.includes(PLAN_USAGE_SCOPE)
}

// The scope the access token declares about itself. Older versions/records may not have stored scopes (empty array),
// which is not "this login has no plan permission", it only means this machine does not know; the scope in the token is the current fact.
// Read it to fill the gap, so that a sync does not judge a good login unusable and never write the route again.
export function scopesFromAccessToken(accessToken) {
  if (!isNonEmptyString(accessToken)) return []
  const claims = decodeJwtPayload(accessToken)
  return claims && isNonEmptyString(claims.scope) ? claims.scope.split(/\s+/).filter(Boolean) : []
}

// ---------- Model catalog ----------

// Level ids accepted by DSH. The raw wire value is kept separately: the user may map a DSH level to
// a newer wire value from the catalog, and that mapping itself is not in this set.
const DSH_REASONING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

// DSH's pi-ai model input only recognizes these two modalities; other values (audio/video…) are not accepted by DSH,
// so only the ones it knows are kept from the declared set.
const DSH_INPUT_MODALITIES = new Set(['text', 'image'])

// Derive DSH's input from the input_modalities of a /v1/models entry.
// Returning undefined means the catalog gave no usable capability information (missing field, or only values DSH does not know),
// so the caller keeps the old configuration/fallback value instead of guessing.
// Collapse a modality list from any source into DSH's input: keep only text/image, drop whitespace and
// case differences, deduplicate, and always put text first; declaring image always implies text
// (the chat input box always sends text, image-only would block plain text too).
// Return undefined when there is no usable modality, meaning "not declared", never a guess.
export function sanitizeInputModalities(raw) {
  if (!Array.isArray(raw)) return undefined
  const found = new Set()
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const modality = value.trim().toLowerCase()
    if (DSH_INPUT_MODALITIES.has(modality)) found.add(modality)
  }
  if (found.size === 0) return undefined
  return found.has('image') ? ['text', 'image'] : ['text']
}

function parseInputModalities(entry) {
  // Both spellings are checked: when the primary field is empty/all values DSH does not know, it must not shadow the fallback field.
  return sanitizeInputModalities(entry.input_modalities)
    ?? sanitizeInputModalities(entry.inputModalities)
}

// Shape of /v1/models: { models: [{ slug, display_name, visibility }] }, unlike the API key's data/id.
export function parseModelList(json) {
  if (!isObject(json) || !Array.isArray(json.models)) return []
  const models = []
  for (const entry of json.models) {
    if (!isObject(entry)) continue
    // Only filter entries that explicitly declare a non-list visibility. visibility is an optional field:
    // previously, as soon as one entry in the list had it, all the others without it were dropped wholesale (a missing
    // field does not mean hidden), and the model catalog shrank for no reason or even became empty.
    if (typeof entry.visibility === 'string' && entry.visibility !== 'list') continue
    if (!isNonEmptyString(entry.slug)) continue
    const model = {
      id: entry.slug,
      name: isNonEmptyString(entry.display_name) ? entry.display_name : entry.slug,
    }
    // input_modalities in the catalog is the only source of what input a model accepts: without reading it,
    // DSH would treat a vision model under the subscription as a text-only model (sending images is rejected at the host layer).
    const input = parseInputModalities(entry)
    if (input !== undefined) model.input = input
    if (Array.isArray(entry.supported_reasoning_levels)) {
      const levels = entry.supported_reasoning_levels.filter(level => isObject(level) && isNonEmptyString(level.effort))
      model.supportedWireEfforts = [...new Set(levels.map(level => level.effort))]
      const efforts = {}
      for (const wire of model.supportedWireEfforts) {
        if (DSH_REASONING_LEVELS.has(wire)) efforts[wire] = wire
        else if (wire === 'none' || wire === 'off') efforts.off = wire
      }
      // DSH requires at least one selectable thinking level in the level table; when there is none, record false,
      // meaning this model offers no level choice, rather than leaving an empty table for DSH to guess from.
      model.reasoningEfforts = Object.keys(efforts).some(level => level !== 'off') ? efforts : false
    }
    models.push(model)
  }
  return models
}

// ---------- Responses request body normalization ----------

// Turn the request body sent by pi-ai into something SIWC accepts:
//   - keep only whitelisted fields;
//   - change system messages to developer;
//   - wrap all tools into a single namespace;
//   - keep reasoning items carrying their own ciphertext for stateless continuation: with store:false, OpenAI requires
//     reasoning items with encrypted_content to be passed back verbatim; passing only the id
//     gives a 404 and multi-turn tool calls break; id-only references, and items with missing or blank
//     ciphertext, are still dropped. The ciphertext only exists after reasoning completes, so status/id are not validated separately.
// Returns a new object and does not modify the input.
export function normalizeResponsesBody(body) {
  if (!isObject(body)) throw new Error('Responses request body must be an object')
  const next = {}
  for (const key of RESPONSES_ALLOWED_KEYS) {
    if (body[key] !== undefined) next[key] = body[key]
  }
  next.store = false
  next.stream = true

  if (typeof next.input === 'string') {
    next.input = [{ role: 'user', content: [{ type: 'input_text', text: next.input }] }]
  }
  if (Array.isArray(next.input)) {
    next.input = next.input
      .filter(function (item) {
        if (!isObject(item)) return false
        if (item.type === 'reasoning') {
          return typeof item.encrypted_content === 'string' && item.encrypted_content.trim().length > 0
        }
        return item.type !== 'item_reference'
      })
      .map(function (item) {
        if (item.role === 'system') return Object.assign({}, item, { role: 'developer' })
        return item
      })
  }

  if (Array.isArray(next.tools) && next.tools.length > 0) {
    const alreadyNamespaced = next.tools.some(function (tool) { return isObject(tool) && tool.type === 'namespace' })
    if (!alreadyNamespaced) {
      next.tools = [{
        type: 'namespace',
        name: 'dsh',
        description: 'Tools provided by DeepSeek Harness',
        tools: next.tools,
      }]
    }
    if (isObject(next.tool_choice)) next.tool_choice = 'auto'
  }

  return next
}
