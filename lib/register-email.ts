/**
 * Kiro Registration via Email Worker / Moemail
 *
 * Alternative to Google OAuth registration. Instead of using Gmail/GSuite
 * accounts, this module uses email addresses from:
 *   - Cloudflare Email Workers (self-hosted)
 *   - Moemail (disposable email service)
 *
 * Flow:
 *   1. Launch stealth browser
 *   2. Navigate to Kiro sign-in page
 *   3. Attempt email-based sign-in (magic link or OTP)
 *   4. Poll email worker for verification email
 *   5. Complete verification (click link or enter code)
 *   6. Capture session cookies + tokens
 *
 * NOTE: Kiro currently only supports Google OAuth for sign-in. If Kiro adds
 * email/password or magic-link login in the future, this module will handle
 * it. For now, this module provides infrastructure for:
 *   - Receiving verification emails during any signup flow
 *   - Email-based 2FA/MFA code retrieval
 *   - Automated email verification for Google accounts that use these
 *     email addresses as recovery/forwarding
 */

import { launchStealthBrowser, type BrowserEngine } from './browser'
import {
  EmailProvider,
  loadEmailWorkerConfig,
  type EmailProviderConfig,
  type VerificationResult
} from './email-worker'
import { captureKiroSession, type KiroSession } from './google-login'
import type { Page, BrowserContext } from 'playwright'
import type { FingerprintProfile } from './fingerprint/types'

type LogCallback = (message: string) => void

// ─── Types ───────────────────────────────────────────────────────────────────

export type RegisterEmailOptions = {
  /** Email address to register with */
  email: string
  /** Password (if email/password auth is supported) */
  password?: string
  /** Email provider configuration */
  emailProvider: EmailProviderConfig
  log: LogCallback
  proxyUrl?: string
  engine?: BrowserEngine
  headless?: boolean
  useFingerprint?: boolean
  fingerprintProfile?: FingerprintProfile
  humanize?: boolean | number
  geoip?: string | boolean
  /** Timeout for waiting for verification email (ms). Default 90s. */
  verificationTimeoutMs?: number
}

export type RegisterEmailResult =
  | {
      success: true
      email: string
      session: KiroSession
      method: 'magic_link' | 'otp' | 'email_password'
    }
  | {
      success: false
      email: string
      error: string
      reason: EmailRegisterFailReason
    }

export type EmailRegisterFailReason =
  | 'kiro_page_load_failed'
  | 'email_signin_not_available'
  | 'email_input_failed'
  | 'verification_email_timeout'
  | 'verification_code_not_found'
  | 'verification_link_failed'
  | 'otp_input_failed'
  | 'post_auth_failed'
  | 'session_capture_failed'
  | 'unknown'

// ─── Kiro Email Sign-in Detection ────────────────────────────────────────────

const KIRO_SIGNIN_URL = 'https://app.kiro.dev/signin'

/** Locators for email-based sign-in option on Kiro's login page */
const EMAIL_SIGNIN_LOCATORS = [
  'button:has-text("Email")',
  'button:has-text("Sign in with email")',
  'button:has-text("Magic link")',
  'a:has-text("Sign in with email")',
  'a:has-text("Email")',
  'input[type="email"][name="email"]',
  'input[type="email"][placeholder*="email" i]',
  '[data-testid*="email-signin" i]',
  'button:has-text("Continue with email")',
]

/** Locators for email input field after clicking email sign-in */
const EMAIL_INPUT_LOCATORS = [
  'input[type="email"]',
  'input[name="email"]',
  'input[placeholder*="email" i]',
  'input[autocomplete="email"]',
]

/** Locators for OTP/code input field */
const OTP_INPUT_LOCATORS = [
  'input[type="text"][name*="code" i]',
  'input[type="number"][name*="code" i]',
  'input[type="text"][name*="otp" i]',
  'input[type="text"][placeholder*="code" i]',
  'input[type="text"][placeholder*="verification" i]',
  'input[autocomplete="one-time-code"]',
  // Multiple single-digit inputs (common OTP pattern)
  'input[maxlength="1"]',
  'input[data-testid*="otp" i]',
  'input[data-testid*="code" i]',
]

/** Submit/Continue button locators */
const SUBMIT_LOCATORS = [
  'button[type="submit"]',
  'button:has-text("Continue")',
  'button:has-text("Submit")',
  'button:has-text("Verify")',
  'button:has-text("Sign in")',
  'button:has-text("Next")',
  'button:has-text("Send")',
  'button:has-text("Lanjutkan")',
  'button:has-text("Kirim")',
]

// ─── Helper Functions ────────────────────────────────────────────────────────

async function humanDelay(min = 120, max = 320): Promise<void> {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min
  return new Promise((r) => setTimeout(r, ms))
}

async function typeHuman(page: Page, text: string): Promise<void> {
  for (const ch of text) {
    await page.keyboard.type(ch, { delay: Math.floor(Math.random() * 90) + 40 })
  }
}

async function findFirstVisible(
  page: Page,
  selectors: string[],
  timeoutMs: number
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      try {
        const el = page.locator(sel).first()
        if (await el.isVisible({ timeout: 200 }).catch(() => false)) {
          return sel
        }
      } catch {
        continue
      }
    }
    await page.waitForTimeout(300)
  }
  return null
}

async function clickFirst(
  page: Page,
  selectors: string[],
  timeoutMs: number
): Promise<boolean> {
  const sel = await findFirstVisible(page, selectors, timeoutMs)
  if (!sel) return false
  try {
    await humanDelay(140, 320)
    const target = page.locator(sel).first()
    await target.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {})
    await target.click({ timeout: 5000 })
    return true
  } catch {
    return false
  }
}

// ─── Main Registration Flow ──────────────────────────────────────────────────

/**
 * Attempt to register/sign-in to Kiro using an email worker address.
 *
 * This handles the full flow:
 *   1. Navigate to Kiro sign-in
 *   2. Look for email-based authentication option
 *   3. Enter email address
 *   4. Wait for verification email via email worker
 *   5. Complete verification (OTP code or magic link)
 *   6. Capture authenticated session
 */
export async function registerKiroWithEmail(
  options: RegisterEmailOptions
): Promise<RegisterEmailResult> {
  const {
    email,
    password,
    emailProvider: providerConfig,
    log,
    proxyUrl,
    engine = 'camoufox',
    headless = true,
    useFingerprint = true,
    humanize = true,
    geoip = !!proxyUrl,
    verificationTimeoutMs = 90_000,
  } = options

  log(`========== Kiro Email Worker signin ==========`)
  log(`account: ${email}`)
  log(`provider: ${providerConfig.type}`)
  log(`engine: ${engine} | headless: ${headless} | proxy: ${proxyUrl ?? '(none)'}`)

  const emailWorker = new EmailProvider(providerConfig, log)

  const session = await launchStealthBrowser({
    engine,
    headless,
    proxyUrl,
    useFingerprint,
    humanize,
    geoip,
    log,
  })

  try {
    const page = session.page
    const context = session.context

    // Step 1: Navigate to Kiro sign-in page
    log('[email-register] navigating to Kiro sign-in page')
    try {
      await page.goto(KIRO_SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 })
    } catch (e) {
      return {
        success: false,
        email,
        error: `Failed to load Kiro sign-in page: ${e instanceof Error ? e.message : String(e)}`,
        reason: 'kiro_page_load_failed',
      }
    }

    await page.waitForTimeout(2000)

    // Step 2: Look for email-based sign-in option
    log('[email-register] looking for email sign-in option')
    const emailSigninSel = await findFirstVisible(page, EMAIL_SIGNIN_LOCATORS, 10000)

    if (!emailSigninSel) {
      // Email sign-in not directly available — Kiro might only support Google OAuth
      // In this case, inform the user
      log('[email-register] email sign-in option not found on Kiro login page')
      log('[email-register] NOTE: Kiro currently only supports Google OAuth')
      log('[email-register] This email worker can still be used for:')
      log('[email-register]   - Google account recovery email verification')
      log('[email-register]   - 2FA code retrieval via email')
      log('[email-register]   - Future email-based login when Kiro supports it')

      return {
        success: false,
        email,
        error: 'Email-based sign-in not available on Kiro. Currently only Google OAuth is supported. ' +
               'Use this email worker module for verification email retrieval with Google accounts.',
        reason: 'email_signin_not_available',
      }
    }

    // Click email sign-in option (if it's a button, not an input)
    const isInput = emailSigninSel.startsWith('input')
    if (!isInput) {
      await clickFirst(page, [emailSigninSel], 5000)
      await page.waitForTimeout(1500)
    }

    // Step 3: Enter email address
    log(`[email-register] entering email: ${email}`)
    const emailInputSel = await findFirstVisible(page, EMAIL_INPUT_LOCATORS, 8000)
    if (!emailInputSel) {
      return {
        success: false,
        email,
        error: 'Email input field not found after clicking email sign-in',
        reason: 'email_input_failed',
      }
    }

    const emailInput = page.locator(emailInputSel).first()
    await emailInput.click()
    await humanDelay(200, 400)
    await typeHuman(page, email)
    await humanDelay(300, 600)

    // Record timestamp before submitting so we only look at emails received after
    const beforeSubmitTs = Date.now()

    // Submit email
    const submitted = await clickFirst(page, SUBMIT_LOCATORS, 5000)
    if (!submitted) {
      // Try pressing Enter as fallback
      await page.keyboard.press('Enter')
    }
    await page.waitForTimeout(3000)

    // Step 4: Detect what verification method is being used
    log('[email-register] detecting verification method...')

    // Check for OTP input (code-based verification)
    const otpSel = await findFirstVisible(page, OTP_INPUT_LOCATORS, 5000)

    if (otpSel) {
      // OTP/Code-based verification
      log('[email-register] OTP input detected — waiting for verification code via email')

      const verification = await emailWorker.waitForVerification(email, {
        timeoutMs: verificationTimeoutMs,
        pollIntervalMs: 3000,
        afterTimestamp: beforeSubmitTs,
      })

      if (!verification.found) {
        return {
          success: false,
          email,
          error: `Verification email not received within ${Math.round(verificationTimeoutMs / 1000)}s`,
          reason: 'verification_email_timeout',
        }
      }

      if (!verification.code) {
        return {
          success: false,
          email,
          error: `Verification email received but no code could be extracted. Subject: "${verification.message.subject}"`,
          reason: 'verification_code_not_found',
        }
      }

      // Enter OTP code
      log(`[email-register] entering OTP code: ${verification.code}`)
      const otpInput = page.locator(otpSel).first()

      // Handle single input (full code) or multiple single-digit inputs
      const inputCount = await page.locator(otpSel).count()
      if (inputCount > 1 && verification.code.length === inputCount) {
        // Multiple single-digit inputs
        for (let i = 0; i < verification.code.length; i++) {
          const input = page.locator(otpSel).nth(i)
          await input.click()
          await humanDelay(50, 150)
          await page.keyboard.type(verification.code[i], { delay: 60 })
        }
      } else {
        // Single input for the full code
        await otpInput.click()
        await humanDelay(100, 250)
        await typeHuman(page, verification.code)
      }

      await humanDelay(300, 600)

      // Submit OTP
      const otpSubmitted = await clickFirst(page, SUBMIT_LOCATORS, 5000)
      if (!otpSubmitted) {
        await page.keyboard.press('Enter')
      }

      await page.waitForTimeout(5000)

    } else {
      // Magic link verification (no OTP input visible)
      log('[email-register] no OTP input — waiting for magic link via email')

      const verification = await emailWorker.waitForVerification(email, {
        timeoutMs: verificationTimeoutMs,
        pollIntervalMs: 3000,
        afterTimestamp: beforeSubmitTs,
      })

      if (!verification.found) {
        return {
          success: false,
          email,
          error: `Verification email not received within ${Math.round(verificationTimeoutMs / 1000)}s`,
          reason: 'verification_email_timeout',
        }
      }

      if (!verification.link) {
        return {
          success: false,
          email,
          error: `Verification email received but no link could be extracted. Subject: "${verification.message.subject}"`,
          reason: 'verification_link_failed',
        }
      }

      // Navigate to magic link
      log(`[email-register] navigating to verification link`)
      try {
        await page.goto(verification.link, { waitUntil: 'domcontentloaded', timeout: 30000 })
      } catch (e) {
        return {
          success: false,
          email,
          error: `Failed to navigate to verification link: ${e instanceof Error ? e.message : String(e)}`,
          reason: 'verification_link_failed',
        }
      }

      await page.waitForTimeout(5000)
    }

    // Step 5: Verify we're authenticated
    log('[email-register] checking post-auth state...')
    const finalUrl = page.url()
    const isOnKiro = /app\.kiro\.dev/i.test(finalUrl) && !/\/signin/i.test(finalUrl)

    if (!isOnKiro) {
      return {
        success: false,
        email,
        error: `Post-auth check failed — landed on ${finalUrl}`,
        reason: 'post_auth_failed',
      }
    }

    // Step 6: Capture session
    log('[email-register] capturing session...')
    try {
      const captured = await captureKiroSession(page, context, email)
      log(
        `[email-register] captured ${captured.cookies.length} cookies, ` +
        `${Object.keys(captured.localStorage).length} localStorage keys`
      )

      return {
        success: true,
        email,
        session: captured,
        method: otpSel ? 'otp' : 'magic_link',
      }
    } catch (e) {
      return {
        success: false,
        email,
        error: `Session capture failed: ${e instanceof Error ? e.message : String(e)}`,
        reason: 'session_capture_failed',
      }
    }

  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log(`[email-register] fatal: ${msg}`)
    return { success: false, email, error: msg, reason: 'unknown' }
  } finally {
    await session.close()
  }
}

// ─── Google Account + Email Worker Combo ─────────────────────────────────────

/**
 * Use email worker to retrieve Google verification codes during OAuth flow.
 *
 * This is useful when:
 *   - Google account uses an email worker address as recovery email
 *   - Google sends a verification code to the recovery email during login
 *   - The email worker address receives 2FA codes forwarded from Gmail
 *
 * Usage: Pass this as a callback to the Google login flow when a challenge
 * requires email verification.
 */
export async function getGoogleVerificationFromEmailWorker(
  emailProvider: EmailProviderConfig,
  recoveryEmail: string,
  log: LogCallback,
  options: {
    timeoutMs?: number
    afterTimestamp?: number
  } = {}
): Promise<VerificationResult> {
  const provider = new EmailProvider(emailProvider, log)
  const { timeoutMs = 60_000, afterTimestamp = Date.now() - 5000 } = options

  log(`[email-worker] waiting for Google verification code at ${recoveryEmail}`)

  return provider.waitForVerification(recoveryEmail, {
    timeoutMs,
    pollIntervalMs: 3000,
    afterTimestamp,
    codePatterns: [
      // Google verification code format
      /G-(\d{6})/,
      /(\d{6})\s+is your Google verification code/i,
      /verification code[:\s]+(\d{6})/i,
      /\b(\d{6})\b/,
    ],
  })
}
