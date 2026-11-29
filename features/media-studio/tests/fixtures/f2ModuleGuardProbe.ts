// Child-process probe for inventoryR2SessionTransport.test.ts — NOT a test file and never imported by the app.
//
// P2.3 WP-7 (F-2) — a GUARDED process (the CLI installs installModuleGuard before loading any application module) must
// never load test code: the R2 test double (tests/helpers/r2TestDouble.ts — its signer holds fixture secrets) is refused
// by EVERY route (relative, absolute, '@/' alias, CommonJS require); an allowed application module still loads (control).
// Nothing is contacted: no network call is made. Prints ONE JSON line.

import path from 'node:path'
import { createRequire } from 'node:module'
import { installModuleGuard } from '../../inventory/inventoryGuards'

async function main(): Promise<void> {
  installModuleGuard()
  const attempts: Record<string, string> = {}
  const attempt = async (name: string, fn: () => Promise<unknown> | unknown) => {
    try { await fn(); attempts[name] = 'LOADED' } catch (e) { attempts[name] = String((e as Error)?.message ?? e).slice(0, 220) }
  }
  const abs = path.resolve(__dirname, '../helpers/r2TestDouble.ts')
  await attempt('relative import', () => import('../helpers/r2TestDouble'))
  await attempt('absolute import', () => import(abs))
  await attempt('alias import', () => import('@/features/media-studio/tests/helpers/r2TestDouble'))
  await attempt('require', () => createRequire(__filename)(abs))
  let control = 'NOT LOADED'
  try { await import('../../inventory/outputPathPolicy'); control = 'LOADED' } catch (e) { control = String((e as Error)?.message ?? e).slice(0, 200) }
  // the '@/' alias itself still resolves for an ALLOWED module after the guard — so an alias failure above is the guard's
  // refusal (jiti reports a refused alias resolution as "Cannot find module"), not a broken alias
  let aliasControl = 'NOT LOADED'
  try { await import('@/features/media-studio/inventory/publicHeadKeyList'); aliasControl = 'LOADED' } catch (e) { aliasControl = String((e as Error)?.message ?? e).slice(0, 200) }
  console.log(JSON.stringify({ attempts, control, aliasControl }))
}

main().then(() => process.exit(0), e => { console.log(JSON.stringify({ fatal: String(e?.stack ?? e).slice(0, 600) })); process.exit(1) })
