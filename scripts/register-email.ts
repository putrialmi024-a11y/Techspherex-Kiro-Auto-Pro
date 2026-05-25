/**
 * CLI script: Kiro registration via Email Worker / Moemail
 *
 * Usage:
 *   npx tsx scripts/register-email.ts [options]
 *
 * Options:
 *   --provider <cloudflare_worker|moemail>   Email provider type
 *   --config <path>                          Path to email-worker.json config
 *   --accounts <path>                        Path to email accounts file
 *   --accounts-state <path>                  Path to state tracking file
 *   --count <n>                              Number of accounts to register
 *   --concurrency <n>                        Parallel workers
 *   --delay <ms>                             Delay between workers
 *   --proxy <url>                            Proxy URL
 *   --engine <camoufox|chromium-stealth>     Browser engine
 *   --headed                                 Run browser in headed mode
 *   --headless                               Run browser in headless mode
 *   -y, --non-interactive                    Skip interactive menu
 */

import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createInterface } from 'node:readline'
import { registerKiroWithEmail, type RegisterEmailResult } from '../lib/register-email'
import {
  loadEmailWorkerConfig,
  loadEmailWorkerAccounts,
  EmailProvider,
  type EmailProviderConfig,
  type EmailWorkerAccount,
} from '../lib/email-worker'
import type { BrowserEngine } from '../lib/browser'
import type { KiroSession } from '../lib/google-login'

type CliOptions = {
  count: number
  concurrency: number
  delayMs: number
  proxyUrl?: string
  headless: boolean
  useFingerprint: boolean
  engine: BrowserEngine
  humanize: boolean
  geoip: boolean
  resultsPath: string
  sessionsDir: string
  accountsPath: string
  accountsStatePath: string
  emailConfigPath: string
  verificationTimeoutMs: number
}

const COLORS = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
  magenta: '\x1b[35m',
}

function print(text: string): void {
  process.stdout.write(text + '\n')
}

function log(color: keyof typeof COLORS, text: string): void {
  process.stdout.write(COLORS[color] + text + COLORS.reset + '\n')
}

function toInt(value: string | undefined, fallback: number) {
  if (!value) return fallback
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) ? n : fallback
}

function parseArgs(argv: string[]): Partial<CliOptions> {
  const get = (name: string) => {
    const idx = argv.indexOf(name)
    if (idx === -1) return undefined
    return argv[idx + 1]
  }
  const has = (name: string) => argv.includes(name)

  const result: Partial<CliOptions> = {}

  if (has('--count') || has('-n')) {
    result.count = toInt(get('--count') ?? get('-n'), 1)
  }
  if (has('--concurrency') || has('-c')) {
    result.concurrency = toInt(get('--concurrency') ?? get('-c'), 1)
  }
  if (has('--delay') || has('-d')) {
    result.delayMs = toInt(get('--delay') ?? get('-d'), 0)
  }
  if (has('--proxy')) result.proxyUrl = get('--proxy')
  if (has('--results')) result.resultsPath = get('--results')
  if (has('--sessionsDir')) result.sessionsDir = get('--sessionsDir')
  if (has('--accounts')) result.accountsPath = get('--accounts')
  if (has('--accounts-state')) result.accountsStatePath = get('--accounts-state')
  if (has('--config')) result.emailConfigPath = get('--config')
  if (has('--verification-timeout')) {
    result.verificationTimeoutMs = toInt(get('--verification-timeout'), 90000)
  }
  if (has('--engine')) {
    const e = get('--engine')
    if (e === 'camoufox' || e === 'chromium-stealth' || e === 'chromium-vanilla') {
      result.engine = e
    }
  }
  if (has('--headed')) result.headless = false
  if (has('--headless')) result.headless = true
  if (has('--no-fingerprint')) result.useFingerprint = false
  if (has('--no-humanize')) result.humanize = false
  if (has('--no-geoip')) result.geoip = false

  return result
}

const DEFAULT_OPTIONS: CliOptions = {
  count: 1,
  concurrency: 1,
  delayMs: 0,
  proxyUrl: undefined,
  headless: true,
  useFingerprint: true,
  engine: 'camoufox',
  humanize: true,
  geoip: true,
  resultsPath: 'show/results-email.json',
  sessionsDir: 'show/sessions',
  accountsPath: 'accounts/email-worker.txt',
  accountsStatePath: 'accounts/email-worker.state.json',
  emailConfigPath: 'accounts/email-worker.json',
  verificationTimeoutMs: 90000,
}

type RunRecord = {
  email: string
  success: boolean
  error?: string
  reason?: string
  method?: string
  sessionFile?: string
  cookieCount?: number
  capturedAt?: number
  accessToken?: string
  idToken?: string
  refreshToken?: string
}

// ─── Account State Tracking ──────────────────────────────────────────────────

type AccountState = {
  used: Record<string, { status: 'success' | 'failed'; reason?: string; at: number }>
}

async function loadState(statePath: string): Promise<AccountState> {
  try {
    const raw = await readFile(resolve(statePath), 'utf-8')
    return JSON.parse(raw) as AccountState
  } catch {
    return { used: {} }
  }
}

async function saveState(statePath: string, state: AccountState): Promise<void> {
  await mkdir(resolve(statePath, '..'), { recursive: true })
  await writeFile(resolve(statePath), JSON.stringify(state, null, 2), 'utf-8')
}

function safeEmailSlug(email: string): string {
  return email.replace(/[^a-zA-Z0-9._-]+/g, '_')
}

async function saveSession(sessionsDir: string, session: KiroSession): Promise<string> {
  const absDir = resolve(sessionsDir)
  await mkdir(absDir, { recursive: true })
  const fname = `${safeEmailSlug(session.email)}.${session.capturedAt}.json`
  const abs = join(absDir, fname)
  await writeFile(abs, JSON.stringify(session, null, 2), 'utf-8')
  return abs
}

// ─── Registration Runner ─────────────────────────────────────────────────────

async function runRegistration(opts: CliOptions): Promise<{ ok: number; fail: number }> {
  const resultsAbs = resolve(opts.resultsPath)
  await mkdir(resolve(opts.resultsPath, '..'), { recursive: true })
  await mkdir(resolve(opts.sessionsDir), { recursive: true })

  // Load email provider config
  let emailConfig: EmailProviderConfig
  try {
    emailConfig = await loadEmailWorkerConfig(opts.emailConfigPath)
    log('green', `Email provider: ${emailConfig.type}`)
  } catch (e) {
    log('red', `Failed to load email config from ${resolve(opts.emailConfigPath)}:`)
    log('red', `  ${e instanceof Error ? e.message : String(e)}`)
    log('dim', `  Create a config file based on accounts/email-worker.example.json`)
    return { ok: 0, fail: 0 }
  }

  // Load accounts
  let accounts: EmailWorkerAccount[]
  try {
    accounts = await loadEmailWorkerAccounts(opts.accountsPath, (m) => print(`[accounts] ${m}`))
  } catch (e) {
    log('red', `Failed to load accounts from ${resolve(opts.accountsPath)}:`)
    log('red', `  ${e instanceof Error ? e.message : String(e)}`)
    log('dim', `  Create an accounts file based on accounts/email-worker.example.txt`)
    return { ok: 0, fail: 0 }
  }

  // Load state
  const state = await loadState(opts.accountsStatePath)

  // Filter available accounts
  const available = accounts.filter(
    (a) => !(a.address.toLowerCase() in state.used)
  )

  if (available.length === 0) {
    log('red', `No unused email worker accounts in ${resolve(opts.accountsPath)}`)
    log('dim', `   total: ${accounts.length} | used: ${Object.keys(state.used).length}`)
    return { ok: 0, fail: 0 }
  }

  const effectiveCount = Math.min(opts.count, available.length)
  if (effectiveCount < opts.count) {
    log('yellow', `Requested ${opts.count} but only ${available.length} accounts unused — running ${effectiveCount}`)
  }

  log('cyan', `Starting ${effectiveCount} registration(s) with ${opts.concurrency} worker(s)`)

  const startedAt = Date.now()
  const records: RunRecord[] = []
  let accountIdx = 0

  // Sequential processing (concurrency to be added later)
  for (let i = 0; i < effectiveCount; i++) {
    if (opts.delayMs > 0 && i > 0) {
      await new Promise((r) => setTimeout(r, opts.delayMs))
    }

    const account = available[accountIdx++]
    const taskNum = i + 1
    const taskLog = (m: string) => process.stdout.write(`[#${taskNum}] ${m}\n`)

    taskLog(`registering: ${account.address}`)

    try {
      const result = await registerKiroWithEmail({
        email: account.address,
        password: account.password,
        emailProvider: emailConfig,
        log: taskLog,
        proxyUrl: opts.proxyUrl,
        engine: opts.engine,
        headless: opts.headless,
        useFingerprint: opts.useFingerprint,
        humanize: opts.humanize,
        geoip: opts.geoip,
        verificationTimeoutMs: opts.verificationTimeoutMs,
      })

      if (result.success) {
        const sessionFile = await saveSession(opts.sessionsDir, result.session)
        records.push({
          email: account.address,
          success: true,
          method: result.method,
          sessionFile,
          cookieCount: result.session.cookies.length,
          capturedAt: result.session.capturedAt,
          accessToken: result.session.tokens?.accessToken,
          idToken: result.session.tokens?.idToken,
          refreshToken: result.session.tokens?.refreshToken,
        })
        state.used[account.address.toLowerCase()] = { status: 'success', at: Date.now() }
        taskLog(`OK: session → ${sessionFile}`)
      } else {
        records.push({
          email: account.address,
          success: false,
          error: result.error,
          reason: result.reason,
        })
        state.used[account.address.toLowerCase()] = {
          status: 'failed',
          reason: result.error,
          at: Date.now(),
        }
        taskLog(`FAILED: ${result.error}`)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      records.push({ email: account.address, success: false, error: msg })
      state.used[account.address.toLowerCase()] = { status: 'failed', reason: msg, at: Date.now() }
      taskLog(`ERROR: ${msg}`)
    }

    // Save state after each attempt
    await saveState(opts.accountsStatePath, state)
  }

  const ok = records.filter((r) => r.success).length
  const fail = records.filter((r) => !r.success).length
  const elapsed = Math.round((Date.now() - startedAt) / 1000)

  print('')
  if (ok > 0 && fail === 0) {
    log('green', `${ok}/${effectiveCount} accounts registered in ${elapsed}s`)
  } else if (ok > 0) {
    log('yellow', `${ok} OK, ${fail} failed in ${elapsed}s`)
  } else {
    log('red', `all ${effectiveCount} attempts failed in ${elapsed}s`)
  }

  // Save results
  let existing: RunRecord[] = []
  try {
    const raw = await readFile(resultsAbs, 'utf-8')
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) existing = parsed
  } catch {}
  const merged = existing.concat(records)
  await writeFile(resultsAbs, JSON.stringify(merged, null, 2), 'utf-8')
  log('green', `results: ${resultsAbs}`)
  log('green', `sessions: ${resolve(opts.sessionsDir)}`)

  return { ok, fail }
}

// ─── Interactive Mode ────────────────────────────────────────────────────────

async function interactiveMode(initialOptions: Partial<CliOptions>): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const question = (prompt: string): Promise<string> =>
    new Promise((r) => rl.question(prompt, r))
  const qd = async (prompt: string, def: string): Promise<string> => {
    const a = await question(`${prompt} [${def}]: `)
    return a.trim() || def
  }

  let currentOptions: CliOptions = { ...DEFAULT_OPTIONS, ...initialOptions }

  const banner = () => {
    print('')
    log('bright', '╔════════════════════════════════════════════════════╗')
    log('bright', '║  Kiro Auto — Email Worker registrar                ║')
    log('bright', '║  Cloudflare Worker / Moemail integration           ║')
    log('bright', '╚════════════════════════════════════════════════════╝')
  }

  const menu = async () => {
    banner()
    let providerType = '(not loaded)'
    try {
      const cfg = await loadEmailWorkerConfig(currentOptions.emailConfigPath)
      providerType = cfg.type
    } catch {}

    let accountCount = 0
    let usedCount = 0
    try {
      const accs = await loadEmailWorkerAccounts(currentOptions.accountsPath)
      accountCount = accs.length
      const st = await loadState(currentOptions.accountsStatePath)
      usedCount = Object.keys(st.used).length
    } catch {}

    print('')
    log('dim', '┌─ Config ─────────────────────────────────────────')
    log('dim', `│ email provider: ${providerType}`)
    log('dim', `│ config: ${resolve(currentOptions.emailConfigPath)}`)
    log('dim', `│ accounts: ${resolve(currentOptions.accountsPath)} (${accountCount - usedCount}/${accountCount} unused)`)
    log('dim', `│ count: ${currentOptions.count}  concurrency: ${currentOptions.concurrency}  delay: ${currentOptions.delayMs}ms`)
    log('dim', `│ engine: ${currentOptions.engine}  headless: ${currentOptions.headless}`)
    log('dim', `│ verification timeout: ${currentOptions.verificationTimeoutMs}ms`)
    log('dim', `│ proxy: ${currentOptions.proxyUrl ?? '(none)'}`)
    log('dim', '└──────────────────────────────────────────────────')
    print('')
    log('cyan', '[1] Start registration')
    log('cyan', '[2] Set count')
    log('cyan', '[3] Set concurrency')
    log('cyan', '[4] Toggle headless')
    log('cyan', '[5] Set proxy')
    log('cyan', '[6] Set accounts file')
    log('cyan', '[7] Set config file')
    log('cyan', '[8] Test email provider (create + poll)')
    log('cyan', '[0] Quit')
    print('')
  }

  let running = true
  await menu()
  while (running) {
    const cmd = (await question(COLORS.green + '> ' + COLORS.reset)).trim().toLowerCase()
    switch (cmd) {
      case '1':
        print('')
        await runRegistration(currentOptions)
        break
      case '2': {
        const v = toInt(await qd('count', String(currentOptions.count)), currentOptions.count)
        currentOptions.count = Math.max(1, v)
        break
      }
      case '3': {
        const v = toInt(await qd('concurrency', String(currentOptions.concurrency)), currentOptions.concurrency)
        currentOptions.concurrency = Math.max(1, v)
        break
      }
      case '4':
        currentOptions.headless = !currentOptions.headless
        break
      case '5': {
        const a = await question(`proxy [${currentOptions.proxyUrl ?? ''}]: `)
        currentOptions.proxyUrl = a.trim() ? a.trim() : undefined
        break
      }
      case '6':
        currentOptions.accountsPath = await qd('accounts file', currentOptions.accountsPath)
        break
      case '7':
        currentOptions.emailConfigPath = await qd('config file', currentOptions.emailConfigPath)
        break
      case '8': {
        // Test email provider
        print('')
        log('cyan', 'Testing email provider...')
        try {
          const cfg = await loadEmailWorkerConfig(currentOptions.emailConfigPath)
          const provider = new EmailProvider(cfg, (m) => print(m))
          const result = await provider.createEmail('test_' + Date.now().toString(36))
          log('green', `Created test email: ${result.address}`)
          log('dim', `Checking inbox...`)
          const messages = await provider.getMessages(result.id ?? result.address)
          log('green', `Inbox has ${messages.length} messages`)
        } catch (e) {
          log('red', `Error: ${e instanceof Error ? e.message : String(e)}`)
        }
        break
      }
      case '0':
      case 'q':
      case 'quit':
      case 'exit':
        running = false
        log('green', 'bye')
        break
      default:
        log('yellow', `unknown: ${cmd}`)
        break
    }
    if (running) {
      print('')
      await menu()
    }
  }
  rl.close()
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const cliArgs = parseArgs(process.argv.slice(2))
  const hasCliArgs = Object.keys(cliArgs).length > 0
  const nonInteractive =
    process.argv.includes('--non-interactive') || process.argv.includes('-y')

  if (hasCliArgs && nonInteractive) {
    const opts: CliOptions = { ...DEFAULT_OPTIONS, ...cliArgs }
    const result = await runRegistration(opts)
    process.exitCode = result.fail > 0 ? 1 : 0
  } else {
    await interactiveMode(cliArgs)
  }
}

main().catch((e) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`)
  process.exitCode = 1
})
