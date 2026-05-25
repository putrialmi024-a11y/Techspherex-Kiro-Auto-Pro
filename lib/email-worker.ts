/**
 * Email Worker / Moemail Integration Module
 *
 * Supports two email provider backends:
 *   1. Cloudflare Email Worker — custom worker that receives emails and exposes
 *      them via a REST API (self-hosted).
 *   2. Moemail — a disposable email service with public/private API.
 *
 * Both are used to:
 *   - Generate temporary email addresses for Kiro registration
 *   - Poll for incoming verification/OTP emails
 *   - Extract verification codes or links from email body
 */

import { fetch, type RequestInit } from 'undici'

type LogCallback = (message: string) => void

// ─── Types ───────────────────────────────────────────────────────────────────

export type EmailProviderType = 'cloudflare_worker' | 'moemail'

export type EmailMessage = {
  id: string
  from: string
  to: string
  subject: string
  body: string        // plain text body
  html?: string       // HTML body (if available)
  receivedAt: number  // unix timestamp ms
}

export type VerificationResult = {
  found: true
  code?: string       // OTP code if found
  link?: string       // verification link if found
  message: EmailMessage
} | {
  found: false
  reason: string
}

// ─── Cloudflare Email Worker Provider ────────────────────────────────────────

export type CloudflareWorkerConfig = {
  type: 'cloudflare_worker'
  /** Base URL of your email worker API, e.g. https://email-worker.your-domain.workers.dev */
  apiUrl: string
  /** Optional API key/token for authentication */
  apiKey?: string
  /** Email domain managed by the worker, e.g. "your-domain.com" */
  domain: string
}

/**
 * Cloudflare Email Worker expected API:
 *
 * GET  /api/inbox?address=<email>         → { messages: EmailMessage[] }
 * POST /api/create?prefix=<prefix>        → { email: string }
 * GET  /api/message/<id>                  → EmailMessage
 * DELETE /api/inbox?address=<email>        → { deleted: number }
 */
async function cfWorkerFetch(
  config: CloudflareWorkerConfig,
  path: string,
  init?: RequestInit
): Promise<any> {
  const url = `${config.apiUrl.replace(/\/$/, '')}${path}`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`
  }
  const resp = await fetch(url, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> ?? {}) },
  })
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`Email Worker API ${resp.status}: ${text.slice(0, 200)}`)
  }
  return resp.json()
}

export async function cfWorkerCreateEmail(
  config: CloudflareWorkerConfig,
  prefix?: string
): Promise<string> {
  const pfx = prefix ?? `kiro_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const data = await cfWorkerFetch(config, `/api/create?prefix=${encodeURIComponent(pfx)}`, {
    method: 'POST',
  })
  return data.email ?? `${pfx}@${config.domain}`
}

export async function cfWorkerGetInbox(
  config: CloudflareWorkerConfig,
  email: string
): Promise<EmailMessage[]> {
  const data = await cfWorkerFetch(config, `/api/inbox?address=${encodeURIComponent(email)}`)
  return (data.messages ?? []) as EmailMessage[]
}

export async function cfWorkerDeleteInbox(
  config: CloudflareWorkerConfig,
  email: string
): Promise<void> {
  await cfWorkerFetch(config, `/api/inbox?address=${encodeURIComponent(email)}`, {
    method: 'DELETE',
  })
}

// ─── Moemail Provider ────────────────────────────────────────────────────────

export type MoemailConfig = {
  type: 'moemail'
  /** Base URL of Moemail API, e.g. https://api.moemail.app or self-hosted instance */
  apiUrl: string
  /** API key for Moemail (if required) */
  apiKey?: string
  /** Default domain for generating addresses */
  domain?: string
}

/**
 * Moemail expected API:
 *
 * POST /api/email/create    body: { prefix?, domain? }    → { address: string, id: string }
 * GET  /api/email/<id>/messages                          → { messages: EmailMessage[] }
 * GET  /api/email/address/<address>/messages              → { messages: EmailMessage[] }
 */
async function moemailFetch(
  config: MoemailConfig,
  path: string,
  init?: RequestInit
): Promise<any> {
  const url = `${config.apiUrl.replace(/\/$/, '')}${path}`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`
    headers['X-API-Key'] = config.apiKey
  }
  const resp = await fetch(url, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> ?? {}) },
  })
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`Moemail API ${resp.status}: ${text.slice(0, 200)}`)
  }
  return resp.json()
}

export type MoemailAccount = {
  address: string
  id: string
}

export async function moemailCreateEmail(
  config: MoemailConfig,
  prefix?: string
): Promise<MoemailAccount> {
  const pfx = prefix ?? `kiro_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const data = await moemailFetch(config, '/api/email/create', {
    method: 'POST',
    body: JSON.stringify({
      prefix: pfx,
      domain: config.domain,
    }),
  })
  return {
    address: data.address ?? data.email ?? `${pfx}@${config.domain ?? 'moemail.app'}`,
    id: data.id ?? data.emailId ?? pfx,
  }
}

export async function moemailGetMessages(
  config: MoemailConfig,
  addressOrId: string
): Promise<EmailMessage[]> {
  // Try by address first, then by ID
  const isEmail = addressOrId.includes('@')
  const path = isEmail
    ? `/api/email/address/${encodeURIComponent(addressOrId)}/messages`
    : `/api/email/${encodeURIComponent(addressOrId)}/messages`

  const data = await moemailFetch(config, path)
  const raw = data.messages ?? data.data ?? []
  return raw.map((m: any) => ({
    id: m.id ?? m.messageId ?? '',
    from: m.from ?? m.sender ?? '',
    to: m.to ?? m.recipient ?? addressOrId,
    subject: m.subject ?? '',
    body: m.text ?? m.body ?? m.textBody ?? '',
    html: m.html ?? m.htmlBody ?? '',
    receivedAt: m.receivedAt ?? m.date ?? m.timestamp ?? Date.now(),
  }))
}

// ─── Unified Email Provider Interface ────────────────────────────────────────

export type EmailProviderConfig = CloudflareWorkerConfig | MoemailConfig

export class EmailProvider {
  private config: EmailProviderConfig
  private log: LogCallback

  constructor(config: EmailProviderConfig, log: LogCallback) {
    this.config = config
    this.log = log
  }

  get type(): EmailProviderType {
    return this.config.type
  }

  get domain(): string {
    if (this.config.type === 'cloudflare_worker') return this.config.domain
    return this.config.domain ?? 'moemail.app'
  }

  /**
   * Create a new temporary email address.
   */
  async createEmail(prefix?: string): Promise<{ address: string; id?: string }> {
    this.log(`[email-worker] creating email (provider=${this.config.type}, prefix=${prefix ?? 'auto'})`)

    if (this.config.type === 'cloudflare_worker') {
      const address = await cfWorkerCreateEmail(this.config, prefix)
      this.log(`[email-worker] created: ${address}`)
      return { address }
    }

    const account = await moemailCreateEmail(this.config, prefix)
    this.log(`[email-worker] created: ${account.address} (id=${account.id})`)
    return { address: account.address, id: account.id }
  }

  /**
   * Get all messages for an email address.
   */
  async getMessages(addressOrId: string): Promise<EmailMessage[]> {
    if (this.config.type === 'cloudflare_worker') {
      return cfWorkerGetInbox(this.config, addressOrId)
    }
    return moemailGetMessages(this.config, addressOrId)
  }

  /**
   * Poll for a new email matching criteria, with timeout.
   */
  async waitForEmail(
    addressOrId: string,
    options: {
      /** Max time to wait in ms. Default 60s. */
      timeoutMs?: number
      /** Poll interval in ms. Default 3s. */
      pollIntervalMs?: number
      /** Only match emails received after this timestamp. */
      afterTimestamp?: number
      /** Subject must contain this string (case-insensitive). */
      subjectContains?: string
      /** From must contain this string (case-insensitive). */
      fromContains?: string
    } = {}
  ): Promise<EmailMessage | null> {
    const {
      timeoutMs = 60_000,
      pollIntervalMs = 3_000,
      afterTimestamp = 0,
      subjectContains,
      fromContains,
    } = options

    this.log(
      `[email-worker] waiting for email to ${addressOrId} (timeout=${timeoutMs}ms, ` +
      `subject=${subjectContains ?? '*'}, from=${fromContains ?? '*'})`
    )

    const deadline = Date.now() + timeoutMs
    let pollCount = 0

    while (Date.now() < deadline) {
      pollCount++
      const messages = await this.getMessages(addressOrId)

      const matching = messages.filter((m) => {
        if (afterTimestamp && m.receivedAt < afterTimestamp) return false
        if (subjectContains && !m.subject.toLowerCase().includes(subjectContains.toLowerCase())) {
          return false
        }
        if (fromContains && !m.from.toLowerCase().includes(fromContains.toLowerCase())) {
          return false
        }
        return true
      })

      if (matching.length > 0) {
        // Return the most recent matching message
        const latest = matching.sort((a, b) => b.receivedAt - a.receivedAt)[0]
        this.log(`[email-worker] found email after ${pollCount} polls: "${latest.subject}"`)
        return latest
      }

      if (Date.now() + pollIntervalMs > deadline) break
      await new Promise((r) => setTimeout(r, pollIntervalMs))
    }

    this.log(`[email-worker] timeout waiting for email (${pollCount} polls)`)
    return null
  }

  /**
   * Wait for a verification email and extract the code/link.
   */
  async waitForVerification(
    addressOrId: string,
    options: {
      timeoutMs?: number
      pollIntervalMs?: number
      afterTimestamp?: number
      /** Custom regex patterns to extract code. Default: common OTP patterns. */
      codePatterns?: RegExp[]
      /** Custom regex patterns to extract verification link. */
      linkPatterns?: RegExp[]
    } = {}
  ): Promise<VerificationResult> {
    const {
      timeoutMs = 90_000,
      pollIntervalMs = 3_000,
      afterTimestamp,
      codePatterns,
      linkPatterns,
    } = options

    const message = await this.waitForEmail(addressOrId, {
      timeoutMs,
      pollIntervalMs,
      afterTimestamp,
      // Common verification email senders
      subjectContains: undefined,
    })

    if (!message) {
      return { found: false, reason: 'timeout_no_email' }
    }

    // Try to extract verification code
    const code = extractVerificationCode(message, codePatterns)
    const link = extractVerificationLink(message, linkPatterns)

    if (!code && !link) {
      this.log(`[email-worker] email found but no code/link extracted from: "${message.subject}"`)
      return { found: true, message, code: undefined, link: undefined }
    }

    this.log(
      `[email-worker] verification extracted: ` +
      `${code ? `code=${code}` : ''}${code && link ? ', ' : ''}${link ? `link=${link.slice(0, 60)}...` : ''}`
    )
    return { found: true, code: code ?? undefined, link: link ?? undefined, message }
  }

  /**
   * Clean up / delete inbox (if supported).
   */
  async deleteInbox(address: string): Promise<void> {
    if (this.config.type === 'cloudflare_worker') {
      await cfWorkerDeleteInbox(this.config, address)
      this.log(`[email-worker] deleted inbox for ${address}`)
    }
    // Moemail: cleanup typically handled by TTL on the service side
  }
}

// ─── Verification Code/Link Extraction ───────────────────────────────────────

const DEFAULT_CODE_PATTERNS: RegExp[] = [
  // 6-digit OTP (most common)
  /\b(\d{6})\b/,
  // "Your code is: 123456" or "verification code: 123456"
  /(?:code|otp|pin|token)\s*(?:is|:)\s*(\d{4,8})/i,
  // "Enter 123456 to verify"
  /(?:enter|use|input)\s+(\d{4,8})\s+(?:to|for)/i,
  // HTML formatted codes (often in <strong> or <b> tags)
  /<(?:strong|b|code|span)[^>]*>\s*(\d{4,8})\s*<\//i,
]

const DEFAULT_LINK_PATTERNS: RegExp[] = [
  // Generic verification/confirm links
  /https?:\/\/[^\s"'<>]+(?:verify|confirm|activate|validate|token|auth)[^\s"'<>]*/i,
  // Kiro-specific callback URLs
  /https?:\/\/[^\s"'<>]*kiro[^\s"'<>]*(?:callback|verify|confirm)[^\s"'<>]*/i,
  // AWS Cognito verification links
  /https?:\/\/[^\s"'<>]*cognito[^\s"'<>]*(?:confirm|verify)[^\s"'<>]*/i,
  // Generic "click here" href
  /href=["'](https?:\/\/[^"']+(?:verify|confirm|activate)[^"']*)["']/i,
]

function extractVerificationCode(
  message: EmailMessage,
  customPatterns?: RegExp[]
): string | null {
  const patterns = customPatterns ?? DEFAULT_CODE_PATTERNS
  const searchText = `${message.subject} ${message.body} ${message.html ?? ''}`

  for (const pattern of patterns) {
    const match = searchText.match(pattern)
    if (match?.[1]) {
      return match[1]
    }
  }
  return null
}

function extractVerificationLink(
  message: EmailMessage,
  customPatterns?: RegExp[]
): string | null {
  const patterns = customPatterns ?? DEFAULT_LINK_PATTERNS
  const searchText = `${message.body} ${message.html ?? ''}`

  for (const pattern of patterns) {
    const match = searchText.match(pattern)
    if (match) {
      // Return the captured group if exists, otherwise the full match
      const link = match[1] ?? match[0]
      // Clean up trailing punctuation that may have been captured
      return link.replace(/[.,;:!?)}\]]+$/, '')
    }
  }
  return null
}

// ─── Configuration Loader ────────────────────────────────────────────────────

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export type EmailWorkerConfigFile = {
  provider: EmailProviderType
  cloudflare_worker?: Omit<CloudflareWorkerConfig, 'type'>
  moemail?: Omit<MoemailConfig, 'type'>
}

/**
 * Load email worker configuration from a JSON file.
 *
 * Expected format (accounts/email-worker.json):
 * ```json
 * {
 *   "provider": "cloudflare_worker",
 *   "cloudflare_worker": {
 *     "apiUrl": "https://email-worker.your-domain.workers.dev",
 *     "apiKey": "your-secret-key",
 *     "domain": "your-domain.com"
 *   },
 *   "moemail": {
 *     "apiUrl": "https://api.moemail.app",
 *     "apiKey": "your-api-key",
 *     "domain": "moemail.app"
 *   }
 * }
 * ```
 */
export async function loadEmailWorkerConfig(
  configPath: string
): Promise<EmailProviderConfig> {
  const abs = resolve(configPath)
  const raw = await readFile(abs, 'utf-8')
  const config: EmailWorkerConfigFile = JSON.parse(raw)

  if (config.provider === 'cloudflare_worker') {
    if (!config.cloudflare_worker) {
      throw new Error('email-worker config: provider=cloudflare_worker but no cloudflare_worker section')
    }
    return { type: 'cloudflare_worker', ...config.cloudflare_worker }
  }

  if (config.provider === 'moemail') {
    if (!config.moemail) {
      throw new Error('email-worker config: provider=moemail but no moemail section')
    }
    return { type: 'moemail', ...config.moemail }
  }

  throw new Error(`email-worker config: unknown provider "${config.provider}"`)
}

// ─── Email Account Pool (analogous to GSuiteAccount pool) ────────────────────

export type EmailWorkerAccount = {
  address: string
  id?: string
  password?: string  // If the email service supports SMTP login
  line: number
}

/**
 * Load email worker accounts from a text file.
 * Format: one email per line, or email:password per line.
 * Lines starting with # or // are comments.
 */
export async function loadEmailWorkerAccounts(
  accountsPath: string,
  log?: LogCallback
): Promise<EmailWorkerAccount[]> {
  const abs = resolve(accountsPath)
  let raw: string
  try {
    raw = await readFile(abs, 'utf-8')
  } catch {
    throw new Error(`Email worker accounts file not found: ${abs}`)
  }

  const lines = raw.split(/\r?\n/)
  const accounts: EmailWorkerAccount[] = []
  const seen = new Set<string>()

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue

    let address: string
    let password: string | undefined

    const sepIdx = trimmed.indexOf(':')
    if (sepIdx !== -1 && trimmed.includes('@')) {
      // Could be email:password or just an email with a colon in it
      const beforeColon = trimmed.slice(0, sepIdx)
      if (beforeColon.includes('@')) {
        // email:password format
        address = beforeColon.trim()
        password = trimmed.slice(sepIdx + 1).trim() || undefined
      } else {
        // Might be user:pass@domain — treat whole thing as email if it has @
        address = trimmed
      }
    } else if (trimmed.includes('@')) {
      address = trimmed
    } else {
      log?.(`⚠ Skipping invalid line ${i + 1}: no email found`)
      continue
    }

    const key = address!.toLowerCase()
    if (seen.has(key)) {
      log?.(`⚠ Duplicate email at line ${i + 1}: ${address!} (skipped)`)
      continue
    }
    seen.add(key)
    accounts.push({ address: address!, password, line: i + 1 })
  }

  return accounts
}
