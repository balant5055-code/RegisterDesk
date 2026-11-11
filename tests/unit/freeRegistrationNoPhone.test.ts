// RD-B3 follow-up — a free registration on a form with NO phone field failed with a 500:
// /submit passed `attendee.phone: undefined` into the registration write, and the Admin SDK rejects
// any `undefined` value. The write now omits an absent optional attendee field. The end-to-end
// check through the real /submit handler is in tests/emulator/freeRegistrationPhone.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import { persistedAttendee } from '@/lib/firebase/firestore/registrations'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const hasUndefined = (v: unknown): boolean =>
  v === undefined || (v !== null && typeof v === 'object' && Object.values(v as Record<string, unknown>).some(hasUndefined))

describe('persistedAttendee', () => {
  it('omits an absent phone (no `undefined` reaches Firestore)', () => {
    const out = persistedAttendee({ name: 'Asha', email: 'asha@rd.test', phone: undefined, formResponses: { f1: 'x' } })
    expect(out).toEqual({ name: 'Asha', email: 'asha@rd.test', formResponses: { f1: 'x' } })
    expect('phone' in out).toBe(false)
    expect(hasUndefined(out)).toBe(false)
  })
  it('omits absent formResponses too (walk-in sends none)', () => {
    expect(persistedAttendee({ name: 'A', email: 'a@rd.test' })).toEqual({ name: 'A', email: 'a@rd.test' })
  })
  it('a supplied phone is stored exactly as given', () => {
    expect(persistedAttendee({ name: 'A', email: 'a@rd.test', phone: '+919876543210' }).phone).toBe('+919876543210')
  })
  it('present values are never altered (an empty string stays an empty string)', () => {
    expect(persistedAttendee({ name: 'A', email: 'a@rd.test', phone: '' })).toEqual({ name: 'A', email: 'a@rd.test', phone: '' })
  })
  it('the registration write uses it', () => {
    expect(code('lib/firebase/firestore/registrations.ts')).toContain('attendee:     persistedAttendee(input.attendee),')
  })
})
