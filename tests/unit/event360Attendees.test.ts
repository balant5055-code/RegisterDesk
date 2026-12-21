// RD-E360-P3 · Event 360 attendee management — pure privacy rules + the routes' source contracts.
//
//   • masking: email / phone / ticket code / sensitive answers never expose their middle characters
//   • reasons: 10–500 characters, trimmed
//   • filters: unknown values are refused; payment and refund are one field; default page 25
//   • rows: a directory row carries no raw contact value and no money
//   • exports: masked rows hide contact columns and sensitive custom fields
//   • source contracts: audit BEFORE answer (reveal + export), Super Admin gates, no-store, no polling,
//     every registration query event-scoped, no collection-wide reads

import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import {
  maskEmail, maskPhone, maskTicketCode, maskedAnswer, checkReason, parseDirectoryFilters, filtersForAudit,
  attendeeRow, maskExportRow, shortenExportReferences, HIDDEN_ANSWER, DEFAULT_PAGE,
} from '@/lib/admin/attendeePrivacy'
import { primaryFilter, matchesRest, scrubContact, refTail, FINANCIAL_EXPORT_KEYS } from '@/lib/admin/event360Attendees'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')
/** Source with comments stripped, so a contract is checked against code, not prose. */
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
const params = (o: Record<string, string>) => (k: string) => o[k] ?? null

const EMAIL = 'lakshmi.venkatesan@example.org'
const PHONE = '+91 98765 43210'

describe('masking', () => {
  it('email keeps only the first/last local character, the host initial and the TLD', () => {
    const m = maskEmail(EMAIL)!
    expect(m).toBe('l•••n@e•••.org')
    expect(m).not.toContain('akshmi')
    expect(m).not.toContain('example')
    expect(maskEmail('ab@x.io')).toBe('a•••@x•••.io')
    expect(maskEmail('')).toBeNull()
    expect(maskEmail(null)).toBeNull()
  })
  it('phone keeps the last three digits only', () => {
    expect(maskPhone(PHONE)).toBe('•'.repeat(7) + '210')
    expect(maskPhone(PHONE)).not.toContain('98765')
    expect(maskPhone('')).toBeNull()
  })
  it('ticket code keeps the prefix and the last two characters', () => {
    const m = maskTicketCode('RD-AB12CD34')!
    expect(m.startsWith('RD-')).toBe(true)
    expect(m.endsWith('34')).toBe(true)
    expect(m).not.toContain('AB12')
  })
  it('sensitive form answers are hidden; contact-looking text in any field is masked', () => {
    expect(maskedAnswer('email', EMAIL)).toEqual({ value: maskEmail(EMAIL), masked: true })
    expect(maskedAnswer('mobile', PHONE)).toEqual({ value: maskPhone(PHONE), masked: true })
    expect(maskedAnswer('address', '12 Gandhi Road')).toEqual({ value: HIDDEN_ANSWER, masked: true })
    expect(maskedAnswer('file', { name: 'aadhaar.pdf' })).toEqual({ value: HIDDEN_ANSWER, masked: true })
    expect(maskedAnswer('text', `guardian ${EMAIL}`).masked).toBe(true)
    expect(maskedAnswer('text', `call ${PHONE}`)).toEqual({ value: HIDDEN_ANSWER, masked: true })
    expect(maskedAnswer('dropdown', 'XL')).toEqual({ value: 'XL', masked: false })
    expect(maskedAnswer('checkbox', ['A', 'B'])).toEqual({ value: 'A, B', masked: false })
  })
  it('scrubContact masks contact details inside a provider error', () => {
    const s = scrubContact(`550 rejected ${EMAIL} / ${PHONE}`)
    expect(s).not.toContain('venkatesan')
    expect(s).not.toContain('98765')
  })
  it('refTail shows only the last four characters', () => {
    expect(refTail('pay_ABCDEFGH1234')).toBe('…1234')
    expect(refTail('')).toBeNull()
  })
})

describe('reasons', () => {
  it('requires 10–500 characters after trimming', () => {
    expect(checkReason(undefined).ok).toBe(false)
    expect(checkReason('   short   ').ok).toBe(false)
    expect(checkReason('x'.repeat(501)).ok).toBe(false)
    const r = checkReason('  Support ticket   #4411 lookup ')
    expect(r).toEqual({ ok: true, reason: 'Support ticket #4411 lookup' })
  })
})

describe('directory filters', () => {
  it('defaults to 25 and accepts only 25/50/100', () => {
    const a = parseDirectoryFilters(params({}))
    expect(a.ok && a.filters.limit).toBe(DEFAULT_PAGE)
    const b = parseDirectoryFilters(params({ limit: '1000' }))
    expect(b.ok && b.filters.limit).toBe(25)
    const c = parseDirectoryFilters(params({ limit: '100' }))
    expect(c.ok && c.filters.limit).toBe(100)
  })
  it('refuses unknown values rather than ignoring them', () => {
    expect(parseDirectoryFilters(params({ status: 'deleted' })).ok).toBe(false)
    expect(parseDirectoryFilters(params({ payment: 'refunded' })).ok).toBe(false)    // a refund state is the refund filter's
    expect(parseDirectoryFilters(params({ refund: 'paid' })).ok).toBe(false)
    expect(parseDirectoryFilters(params({ checkin: 'maybe' })).ok).toBe(false)
    expect(parseDirectoryFilters(params({ passId: 'a/b' })).ok).toBe(false)
    expect(parseDirectoryFilters(params({ payment: 'paid', refund: 'refunded' })).ok).toBe(false)
  })
  it('maps the refund filter onto paymentStatus', () => {
    const r = parseDirectoryFilters(params({ refund: 'refund_pending' }))
    expect(r.ok && r.filters.payment).toBe('refund_pending')
  })
  it('one equality goes to the index; the rest are checked in memory', () => {
    const r = parseDirectoryFilters(params({ status: 'confirmed', passId: 'p1', checkin: 'no' }))
    if (!r.ok) throw new Error('parse')
    expect(primaryFilter(r.filters)).toEqual({ field: 'status', value: 'confirmed' })
    expect(matchesRest({ status: 'confirmed', passId: 'p1', checkedIn: false }, r.filters, 'status')).toBe(true)
    expect(matchesRest({ status: 'confirmed', passId: 'p2', checkedIn: false }, r.filters, 'status')).toBe(false)
    expect(matchesRest({ status: 'confirmed', passId: 'p1', checkedIn: true }, r.filters, 'status')).toBe(false)
  })
  it('the audit copy of the filters never carries the search text', () => {
    const r = parseDirectoryFilters(params({ q: EMAIL, status: 'confirmed' }))
    if (!r.ok) throw new Error('parse')
    const a = filtersForAudit(r.filters)
    expect(JSON.stringify(a)).not.toContain('lakshmi')
    expect(a.searched).toBe(true)
  })
})

describe('rows and exports', () => {
  const reg = {
    attendee: { name: 'Lakshmi V', email: EMAIL, phone: PHONE, formResponses: { f1: 'x' } },
    ticketCode: 'RD-AB12CD34', passId: 'p1', passName: 'Full', status: 'confirmed', paymentStatus: 'paid',
    amount: 150000, paymentId: 'pay_SECRET1234', checkedIn: false, registeredAt: '2026-12-01T10:00:00.000Z',
  }
  it('a directory row carries no raw contact value and no money', () => {
    const row = attendeeRow('r1', reg)
    const s = JSON.stringify(row)
    expect(s).not.toContain('lakshmi.venkatesan')
    expect(s).not.toContain('98765')
    expect(s).not.toContain('AB12CD')
    expect(s).not.toContain('150000')
    expect(s).not.toContain('pay_')
    expect(row.name).toBe('Lakshmi V')
  })
  it('a masked export row hides contact columns and sensitive custom fields only', () => {
    const types = { f1: 'mobile', f2: 'dropdown', f3: 'file', f4: 'text', f5: 'textarea', f6: 'number' }
    const out = maskExportRow({ email: EMAIL, phone: PHONE, ticketCode: 'RD-AB12CD34', 'form:f1': PHONE, 'form:f2': 'XL', 'form:f3': 'id.pdf', name: 'Lakshmi V',
      'form:f4': `${EMAIL}. Call ${PHONE}`, 'form:f5': EMAIL, 'form:f6': 7, 'form:gone': `ring ${PHONE}`, emailFailureReason: `bounced ${EMAIL}`,
    }, types, 'form:', scrubContact)
    expect(JSON.stringify(out)).not.toContain('venkatesan')
    expect(JSON.stringify(out)).not.toContain('98765')
    expect(out['form:f2']).toBe('XL')
    expect(out['form:f3']).toBe(HIDDEN_ANSWER)
    expect(out['form:f4']).toBe(HIDDEN_ANSWER)                 // words around an address: the whole answer is hidden
    expect(out['form:f5']).toBe(maskedAnswer('textarea', EMAIL).value)
    expect(out['form:gone']).toBe(HIDDEN_ANSWER)               // a question no longer on the form
    expect(out['form:f6']).toBe(7)                             // an ordinary answer keeps its value and type
    expect(out.name).toBe('Lakshmi V')
  })
  it('payment, order and refund references are shortened', () => {
    expect(shortenExportReferences({ paymentId: 'pay_SECRET1234', razorpayOrderId: 'order_SECRET5678', refundId: 'rfnd_SECRET9012', referenceNumber: null, amount: 10 }))
      .toEqual({ paymentId: '…1234', razorpayOrderId: '…5678', refundId: '…9012', referenceNumber: null, amount: 10 })
  })
  it('money and gateway columns are named for removal from a non-Super-Admin export', () => {
    for (const k of ['amount', 'paymentId', 'razorpayOrderId', 'refundAmount', 'refundId']) expect(FINANCIAL_EXPORT_KEYS.has(k)).toBe(true)
  })
})

describe('source contracts', () => {
  const R = 'app/api/admin/events/[slug]/attendees'
  const lib = code('lib/admin/event360Attendees.ts')

  it('reveal: Super Admin gate, reason, and the audit write awaited before the contact data is built', () => {
    const route = code(`${R}/[registrationId]/reveal/route.ts`)
    expect(route).toMatch(/requireSuperAdmin\(req\)/)
    expect(route).toMatch(/checkReason\(/)
    expect(route).toMatch(/REVEAL_AUDIT_FAILED[\s\S]*status: 503/)
    const fn = lib.slice(lib.indexOf('export async function revealAttendee'), lib.indexOf('export const FINANCIAL_EXPORT_KEYS'))
    const audit = fn.indexOf('await logAdminAction(')
    const answer = fn.indexOf('email: str(a.email)')
    expect(audit).toBeGreaterThan(0)
    expect(answer).toBeGreaterThan(audit)
    expect(fn).toMatch(/throw new AuditWriteError/)
  })

  it('export: Super Admin gate, reason, build → awaited audit → file; 503 without a file when the audit fails', () => {
    const route = code(`${R}/export/route.ts`)
    expect(route).toMatch(/requireSuperAdmin\(req\)/)
    expect(route).toMatch(/checkReason\(/)
    expect(route).toMatch(/export async function POST/)
    expect(route).not.toMatch(/export async function GET/)
    const audit = route.indexOf('await logAdminAction(audit(built, true))')
    const file = route.indexOf('return new Response(')
    expect(audit).toBeGreaterThan(0)
    expect(file).toBeGreaterThan(audit)
    expect(route).toMatch(/EXPORT_AUDIT_FAILED[\s\S]*status: 503/)
  })

  it('directory and drawer: admin gate; money only through the existing financialGuard', () => {
    const list = code(`${R}/route.ts`)
    const detail = code(`${R}/[registrationId]/route.ts`)
    expect(list).toMatch(/resolveAdminUid\(/)
    expect(detail).toMatch(/resolveAdminUid\(/)
    expect(detail).toMatch(/const financial = await isSuperAdminRequest\(req\)/)
    expect(list).not.toMatch(/financial/)
  })

  it('every route answers no-store and none writes registrations', () => {
    for (const f of ['route.ts', '[registrationId]/route.ts', '[registrationId]/reveal/route.ts', 'export/route.ts']) {
      const s = code(`${R}/${f}`)
      expect(s).toMatch(/no-store/)
      expect(s).not.toMatch(/(?<!headers)\.(set|update|delete)\(/)
    }
    expect(lib).not.toMatch(/\.(set|update|delete|create)\(\s*[{a-z]/)
  })

  it('every registration query is pinned to the event; no collection-wide reads', () => {
    const lines = lib.split('\n').filter(l => l.includes("collection('registrations')"))
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines) {
      const ok = /\.doc\(/.test(l) || /where\('eventSlug'/.test(l) || /where\('ticketCode'/.test(l) || /where\('organizerUid', '==', scope\.owner\)/.test(l) || /=> adminDb\.collection\('registrations'\)$/.test(l.trim())
      expect(ok, l).toBe(true)
    }
    // The ticket lookup is the one cross-event index; its hits are re-checked against the event.
    expect(lib).toMatch(/where\('ticketCode'[\s\S]{0,120}filter\(d => inScope\(d\.data\(\), scope\)\)/)
    for (const c of ['emailLogs', 'paymentIntents', 'registrationRefunds']) {
      for (const l of lib.split('\n').filter(x => x.includes(`collection('${c}')`))) expect(l).toMatch(/where\('registrationId', '==', registrationId\)\.limit\(/)
    }
    expect(lib).not.toMatch(/collectionGroup\(/)
  })

  it('counts come from the registration counter, not from reading registrations', () => {
    const fn = lib.slice(lib.indexOf('export async function directoryCounts'), lib.indexOf('export interface FormAnswerView'))
    expect(fn).toMatch(/getEventStats\(slug\)/)
    expect(fn).not.toMatch(/collection\(|\.count\(\)|aggregate/)
  })

  it('the UI never polls and reads only masked data except after a reveal', () => {
    const ui = code('app/(admin)/admin/events/[slug]/AttendeeSections.tsx')
    expect(ui).not.toMatch(/setInterval|onSnapshot|refreshInterval/)
    expect(ui).toMatch(/\/reveal`, \{ method: 'POST'/)
    expect(ui).not.toMatch(/localStorage|sessionStorage/)
  })

  it('both new audit actions are registered', () => {
    const c = read('lib/admin/auditConstants.ts')
    expect(c).toContain("'registration.pii_revealed'")
    expect(c).toContain("'registration.attendee_export'")
  })
})
