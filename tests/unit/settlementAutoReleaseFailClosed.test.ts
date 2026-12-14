// RD-FIN-AUTOREL — settlements.autoRelease is FAIL-CLOSED. Every path that falls back to the code default
// (missing document, unreadable document, missing section / field, invalid section) resolves autoRelease to
// false; only a STORED, VALID autoRelease: true turns the hourly release cron on. Pure resolver + the service's
// load paths (Firestore mocked). The cron route itself is covered on the emulator (settlementAutoReleaseFailClosed.emu).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BUSINESS_CONFIG_DEFAULTS, resolveSection, resolveBusinessConfig, CONFIG_SECTION_REGISTRY } from '@/lib/config/businessConfig'

// Production's stored settlements section as read (read-only) on 2026-12-14 — config version 27.
const PROD_SETTLEMENTS = {
  currency: 'INR', retryMaxAttempts: 3, allowHolidaySettlement: true, retryEnabled: true, settlementWindowEndHour: 24,
  allowPartialSettlement: true, maximumDailySettlements: 0, mode: 'automatic', settlementFeePercent: 0, chargebackHandling: 'manual',
  maximumSettlementAmountPaise: 0, settlementTaxPercent: 0, holdHours: 48, manualApprovalRequired: false, autoRelease: false,
  refundHandling: 'deduct_from_balance', allowWeekendSettlement: true, maximumSettlementsPerRun: 2000, settlementFeeFlatPaise: 0,
  minimumSettlementAmountPaise: 0, settlementWindowStartHour: 0, description: '', schedule: 'manual', displayName: 'Settlements',
  frozen: false, metadata: {}, enabled: true,
}
const auto = (stored: unknown) => resolveSection('settlements', stored as never).autoRelease

describe('RD-FIN-AUTOREL · resolver (pure)', () => {
  it('the code default is false', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.settlements.autoRelease).toBe(false)
    expect(CONFIG_SECTION_REGISTRY.settlements.validate(BUSINESS_CONFIG_DEFAULTS.settlements).valid).toBe(true)
  })

  it('missing: no stored layer, empty layer, no settlements section, section without the field ⇒ false', () => {
    expect(auto(undefined)).toBe(false)
    expect(auto({})).toBe(false)
    expect(auto({ payments: { activeProvider: 'razorpay' } })).toBe(false)
    expect(auto({ settlements: {} })).toBe(false)
    expect(auto({ settlements: { holdHours: 24 } })).toBe(false)
  })

  it('invalid: a section that fails validation (even one asking for autoRelease: true) ⇒ false', () => {
    expect(auto({ settlements: { autoRelease: true, holdHours: -1 } })).toBe(false)
    expect(auto({ settlements: { autoRelease: true, schedule: 'hourly' } })).toBe(false)
    expect(auto({ settlements: { autoRelease: true, mode: 'auto' } })).toBe(false)
    expect(auto({ settlements: { autoRelease: 'true' } })).toBe(false)
    expect(auto({ settlements: { autoRelease: 1 } })).toBe(false)
  })

  it('valid autoRelease false ⇒ false; valid autoRelease true ⇒ true', () => {
    expect(auto({ settlements: { autoRelease: false } })).toBe(false)
    expect(auto({ settlements: { autoRelease: true } })).toBe(true)
  })

  it('production’s stored section resolves exactly as stored (autoRelease false); flipping only autoRelease gives true', () => {
    const r = resolveSection('settlements', { settlements: PROD_SETTLEMENTS } as never)
    expect(r).toMatchObject({ enabled: true, frozen: false, autoRelease: false, holdHours: 48, schedule: 'manual', mode: 'automatic', maximumSettlementsPerRun: 2000 })
    expect(auto({ settlements: { ...PROD_SETTLEMENTS, autoRelease: true } })).toBe(true)
  })

  it('runtime overrides still win (in-memory test / emergency layer)', () => {
    expect(resolveSection('settlements', undefined, { settlements: { autoRelease: true } } as never).autoRelease).toBe(true)
    expect(resolveSection('settlements', { settlements: { autoRelease: true } } as never, { settlements: { autoRelease: false } } as never).autoRelease).toBe(false)
  })

  it('no other settlements default and no other section changed', () => {
    const d = BUSINESS_CONFIG_DEFAULTS.settlements
    expect(d).toMatchObject({ enabled: true, holdHours: 48, frozen: false, maximumSettlementsPerRun: 2000, schedule: 'manual', mode: 'automatic', manualApprovalRequired: false })
    const resolved = resolveBusinessConfig(undefined)
    for (const k of Object.keys(BUSINESS_CONFIG_DEFAULTS) as Array<keyof typeof BUSINESS_CONFIG_DEFAULTS>) {
      expect(resolved[k]).toEqual(BUSINESS_CONFIG_DEFAULTS[k])
    }
  })
})

// ── The service's own load paths (Firestore mocked) ──
const fx = vi.hoisted(() => ({ mode: 'ok' as 'ok' | 'throw' | 'missing', data: {} as Record<string, unknown> }))
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: () => ({
      doc: () => ({
        get: async () => {
          if (fx.mode === 'throw') throw new Error('14 UNAVAILABLE: simulated config read failure')
          return fx.mode === 'missing' ? { exists: false, data: () => undefined } : { exists: true, data: () => fx.data }
        },
      }),
    }),
  },
}))

describe('RD-FIN-AUTOREL · BusinessConfigurationService load paths', () => {
  beforeEach(() => { fx.mode = 'ok'; fx.data = {} })
  const read = async () => {
    const { BusinessConfigurationService } = await import('@/lib/config/businessConfigService')
    const svc = new BusinessConfigurationService()
    return { s: await svc.getSection('settlements'), layer: await svc.getStoredLayer() }
  }

  it('unreadable document (read throws) — even when production would store true ⇒ false', async () => {
    fx.mode = 'throw'
    const { s, layer } = await read()
    expect(layer.loadFailed).toBe(true)
    expect(s.autoRelease).toBe(false)
  })

  it('missing document ⇒ false', async () => {
    fx.mode = 'missing'
    expect((await read()).s.autoRelease).toBe(false)
  })

  it('stored invalid section ⇒ false; stored valid false ⇒ false; stored valid true ⇒ true', async () => {
    fx.data = { _meta: { version: 3 }, settlements: { autoRelease: true, holdHours: -1 } }
    expect((await read()).s.autoRelease).toBe(false)
    fx.data = { _meta: { version: 3 }, settlements: PROD_SETTLEMENTS }
    expect((await read()).s.autoRelease).toBe(false)
    fx.data = { _meta: { version: 3 }, settlements: { ...PROD_SETTLEMENTS, autoRelease: true } }
    expect((await read()).s.autoRelease).toBe(true)
  })
})
