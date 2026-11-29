// RD-STORAGE Commit 1 — the inventory tooling requires Node.js >= 22.15 (module.registerHooks, layer 2 of the module
// guard). On older Node the guard used to install WITHOUT that layer; it now refuses, and every script refuses before
// doing anything. package.json "engines" is intentionally unchanged (Vercel reads it for the deployed app).

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { INVENTORY_MIN_NODE, inventoryNodeSupported } from '@/features/media-studio/inventory/inventoryGuards'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8')

describe('inventory tooling · Node.js requirement', () => {
  it('the minimum is 22.15.0 and the comparison is numeric, per component', () => {
    expect(INVENTORY_MIN_NODE).toBe('22.15.0')
    for (const v of ['22.15.0', '22.15.1', '22.16.0', 'v22.16.0', '22.100.0', '23.0.0', '24.1.0']) expect(inventoryNodeSupported(v), v).toBe(true)
    for (const v of ['22.14.9', '22.9.0', '22.0.0', '21.99.99', '20.18.0', '', 'x.y.z', '22']) expect(inventoryNodeSupported(v), v).toBe(false)
  })

  it('this test process meets it (the suite would otherwise skip the guard probes)', () => {
    expect(inventoryNodeSupported()).toBe(true)
  })

  it('installModuleGuard fails CLOSED before installing anything when a layer is unavailable', () => {
    const src = read('features/media-studio/inventory/inventoryGuards.ts')
    const fn = src.slice(src.indexOf('export function installModuleGuard'))
    const check = fn.indexOf("if (!inventoryNodeSupported() || typeof mod.registerHooks !== 'function')")
    expect(check).toBeGreaterThan(0)
    expect(check).toBeLessThan(fn.indexOf('mod._resolveFilename = function'))
    expect(fn.slice(check, check + 300)).toContain('throw new InventoryTripwireError')
  })

  it('every inventory and reconciliation script refuses on an unsupported Node before doing anything else', () => {
    for (const s of ['import-inventory-dataset', 'inventory-emulator', 'inventory-extract', 'inventory-offline',
      'merge-reconcile-reports', 'plan-public-backfill', 'reconcile-public-media']) {
      const src = read(`scripts/${s}.ts`)
      expect(src, s).toMatch(/if \(!inventoryNodeSupported\(\)\)/)
      expect(src, s).toContain('INVENTORY_MIN_NODE')
    }
  })

  it('the application engines field is unchanged (only the local tooling needs 22.15)', () => {
    expect(JSON.parse(read('package.json')).engines.node).toBe('>=22.0.0')
  })
})
