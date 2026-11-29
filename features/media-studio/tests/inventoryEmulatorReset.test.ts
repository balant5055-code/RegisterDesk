// RD-STORAGE Commit 1 — emulator reset safety and the dedicated inventory project.
//
// The importer's --reset-emulator-test-only used to call the emulator's whole-project "clear all data" endpoint. With
// the old default project (demo-registerdesk, the shared development emulator) that wiped EVERY collection, and the
// inventory collections (events, mediaGalleries, mediaAssets, mediaSettings, system) are the application's own
// collections there. These pin the fix:
//   • imports, resets and scans accept only a dedicated `demo-rdinv-<name>` project; demo-registerdesk is refused;
//   • a reset deletes only the five inventory collections' documents, one at a time, and touches nothing else;
//   • the whole-project endpoint is never requested.

import { afterEach, describe, expect, it } from 'vitest'
import { createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { createEmulatorFirestore, INVENTORY_COLLECTIONS } from '@/features/media-studio/inventory/emulatorFirestore'
import { createEmulatorFirestoreCounter } from '@/features/media-studio/inventory/extraction/emulatorCounter'
import { isDedicatedInventoryProject, InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'

const PROJECT = 'demo-rdinv-reset'
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })

describe('dedicated inventory emulator project', () => {
  it('accepts only demo-rdinv-<name>; refuses the shared development project and every other id', () => {
    for (const ok of ['demo-rdinv-local', 'demo-rdinv-test', 'demo-rdinv-a1-b2']) expect(isDedicatedInventoryProject(ok), ok).toBe(true)
    for (const bad of ['demo-registerdesk', 'demo-other', 'registerdesk-c91a3', 'demo-rdinv-', 'demo-rdinv-UPPER', 'rdinv-x', '']) {
      expect(isDedicatedInventoryProject(bad), bad).toBe(false)
    }
  })

  it('the seeder (import + reset), the scan reader and the counter all refuse demo-registerdesk', () => {
    const hostPort = '127.0.0.1:8080'
    expect(() => createEmulatorSeeder({ hostPort, projectId: 'demo-registerdesk' })).toThrow(InventoryTripwireError)
    expect(() => createEmulatorFirestore({ hostPort, projectId: 'demo-registerdesk' })).toThrow(/dedicated inventory emulator project/)
    expect(() => createEmulatorFirestoreCounter({ hostPort, projectId: 'demo-registerdesk' })).toThrow(/dedicated inventory emulator project/)
  })
})

describe('scoped reset', () => {
  it('deletes only the inventory collections, one document at a time, and never calls the whole-project endpoint', async () => {
    const server = await startFakeFirestoreRest(PROJECT, {
      events:        { e1: { name: 'Run' }, e2: { name: 'Walk' } },
      mediaAssets:   { a1: { status: 'ready' } },
      system:        { _inventoryImport: { datasetId: 'x' } },
      // NOT inventory collections — a reset must never touch them
      registrations: { r1: { email: 'kept' } },
      users:         { u1: { name: 'kept' } },
    }, { writable: true })
    servers.push(server)
    const seeder = createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT })

    const r = await seeder.resetTestOnly()
    expect(r.deleted).toBe(4)
    for (const c of INVENTORY_COLLECTIONS) expect(Object.keys(server.data[c] ?? {}), c).toEqual([])
    expect(Object.keys(server.data.registrations)).toEqual(['r1'])
    expect(Object.keys(server.data.users)).toEqual(['u1'])
    expect(server.requests.some(q => q.path.includes('/emulator/v1/'))).toBe(false)
    expect(server.requests.filter(q => q.method === 'DELETE').every(q => /\/documents\/(events|mediaGalleries|mediaAssets|mediaSettings|system)\/[^/]+$/.test(q.path))).toBe(true)
    expect(await seeder.isEmpty()).toBe(true)
  })

  it('a reset of an already-empty project deletes nothing', async () => {
    const server = await startFakeFirestoreRest(PROJECT, {}, { writable: true })
    servers.push(server)
    expect((await createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT }).resetTestOnly()).deleted).toBe(0)
    expect(server.requests.filter(q => q.method === 'DELETE')).toEqual([])
  })
})
