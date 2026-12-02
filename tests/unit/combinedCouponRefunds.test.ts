// RD-COUPON-COMBINED · Stage 6 — net-value, exact refund valuation for version-2 lots.
// Version-1 lots keep the historical per-part floor (valueUnits unchanged for them).
import { describe, it, expect } from 'vitest'
import { valueUnits, type PurchaseLot } from '@/lib/wallet/serviceRequestRules'

const lot = (over: Partial<PurchaseLot> = {}): PurchaseLot => ({ orderId: 'o1', at: 1, quantity: 3, totalPaise: 1000, ...over })

describe('valueUnits — version-2 exact lots', () => {
  it('repeated single-unit refunds of an exact lot sum to its net total to the paisa', () => {
    const l = lot({ exact: true, quantity: 3, totalPaise: 1000 })
    let removed = 0, sum = 0
    for (let i = 0; i < 3; i++) { sum += valueUnits([l], 0, removed, 1)!.valuePaise; removed += 1 }
    expect(sum).toBe(1000)
  })

  it('version-1 lot keeps the per-part floor (unchanged behaviour)', () => {
    const l = lot({ quantity: 3, totalPaise: 1000 })
    let removed = 0, sum = 0
    for (let i = 0; i < 3; i++) { sum += valueUnits([l], 0, removed, 1)!.valuePaise; removed += 1 }
    expect(sum).toBe(999)
    expect(valueUnits([l], 0, 0, 3)!.valuePaise).toBe(1000)
  })

  it('400 / 350 / 250 partial splits of a net 1,999-paise lot telescope exactly', () => {
    const l = lot({ exact: true, quantity: 1000, totalPaise: 1999 })
    const a = valueUnits([l], 0, 0, 400)!.valuePaise
    const b = valueUnits([l], 0, 400, 350)!.valuePaise
    const c = valueUnits([l], 0, 750, 250)!.valuePaise
    expect(a + b + c).toBe(1999)
  })

  it('1 / 199 split never exceeds the lot and sums exactly', () => {
    const l = lot({ exact: true, quantity: 200, totalPaise: 12345 })
    const a = valueUnits([l], 0, 0, 1)!.valuePaise
    const b = valueUnits([l], 0, 1, 199)!.valuePaise
    expect(a + b).toBe(12345)
    expect(a).toBeLessThanOrEqual(12345)
  })

  it('property: any partition of an exact lot sums to its total, with used units in front', () => {
    let seed = 7
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let t = 0; t < 500; t++) {
      const q = 1 + rnd(300), total = rnd(5_000_000), used = rnd(q + 1)
      const l = lot({ exact: true, quantity: q, totalPaise: total })
      let removed = 0, sum = 0
      while (removed < q - used) {
        const k = 1 + rnd(q - used - removed)
        const v = valueUnits([l], used, removed, k)!
        expect(v.valuePaise).toBeGreaterThanOrEqual(0)
        sum += v.valuePaise; removed += k
      }
      // the refunded (newest) units are worth exactly total − F(used)
      expect(sum).toBe(total - Math.floor((used * total) / q))
    }
  })

  it('mixed v1 + v2 lots: each lot valued by its own rule', () => {
    const v1 = lot({ orderId: 'a', at: 1, quantity: 3, totalPaise: 1000 })
    const v2 = lot({ orderId: 'b', at: 2, quantity: 3, totalPaise: 1000, exact: true })
    const r = valueUnits([v1, v2], 0, 0, 4)!
    expect(r.parts).toEqual([
      { orderId: 'a', units: 1, valuePaise: 333 },
      { orderId: 'b', units: 3, valuePaise: 1000 },
    ])
    expect(valueUnits([v1, v2], 0, 0, 7)).toBeNull()
  })
})
