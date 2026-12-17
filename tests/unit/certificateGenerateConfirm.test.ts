// Certificate generation asks first. The REAL IssueBulkPanel and the REAL API client run here; only the network is a
// stub, so "nothing happened" means no generation request left the panel — and generation, capacity use and WhatsApp
// all live behind those requests (lib/certificates/generate.ts).
//
// The repo has no DOM library, so React's state hooks are replaced by a minimal runtime: the component is called,
// its element tree is searched, handlers are invoked, and it is called again with the new state.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const rt = vi.hoisted(() => ({ cells: [] as unknown[], i: 0, effects: [] as (() => void)[] }))
vi.mock('react', async orig => {
  const real = await orig<typeof import('react')>()
  const cell = (init: () => unknown) => { const k = rt.i++; if (!(k in rt.cells)) rt.cells[k] = init(); return k }
  const hooks = {
    useState: (init: unknown) => {
      const k = cell(() => (typeof init === 'function' ? (init as () => unknown)() : init))
      return [rt.cells[k], (v: unknown) => { rt.cells[k] = typeof v === 'function' ? (v as (p: unknown) => unknown)(rt.cells[k]) : v }]
    },
    useRef: (v: unknown) => rt.cells[cell(() => ({ current: v }))],
    useCallback: (fn: unknown) => rt.cells[cell(() => fn)],
    useEffect: (fn: () => void) => { cell(() => { rt.effects.push(fn); return true }) },   // once, like a mount effect
  }
  return { ...real, ...hooks, default: { ...real, ...hooks } }
})
// The shared Dialog portals into document.body; here it renders in place.
vi.mock('@/components/ui', () => ({
  IconButton: 'button',
  Dialog: (p: { title: string; children: ReactNode; footer: ReactNode }) => createElement('section', null, p.title, p.children, p.footer),
}))

import IssueBulkPanel from '@/components/certificates/hub/IssueBulkPanel'
import GenerateConfirmDialog from '@/components/certificates/hub/GenerateConfirmDialog'
import { makeCertApi } from '@/components/certificates/hub/api'
import { CHECKIN_GENERATION_FACTS, claimSubmission, generationCountText, generationFacts, type GenerationRequest } from '@/lib/certificates/generationConfirm'

type Props = Record<string, unknown> & { children?: ReactNode }
type El = ReactElement<Props>

const calls: { path: string; method: string; body: unknown }[] = []
let postReply: () => Promise<{ status: number; body: unknown }>
let preferences: object = {}
const JOB = { jobId: 'J1', status: 'completed', scope: 'all', counts: { total: 3, processed: 3, succeeded: 3, failed: 0 } }
const people = ['r1', 'r2', 'r3'].map(id => ({ id, status: 'confirmed', attendee: { name: `Person ${id}`, email: `${id}@rd.test` } }))

beforeEach(() => {
  rt.cells = []; rt.i = 0; rt.effects = []; calls.length = 0
  postReply = async () => ({ status: 200, body: { success: true, created: true, job: JOB } })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = String(url).replace('/api/organizer/events/E1', ''), method = init?.method ?? 'GET'
    calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : null })
    const r = path.endsWith('/process') ? { status: 200, body: { result: { done: true }, job: JOB } }
      : method === 'POST' ? await postReply()
      : path === '/whatsapp-preferences' ? { status: 200, body: preferences }
      : path.startsWith('/registrations') ? { status: 200, body: { registrations: path.includes('all=true') ? people : [], stats: { confirmed: 1234, checkedIn: 56 } } }
      : path.endsWith('/stats') ? { status: 200, body: { certificateCapacity: { state: 'available', purchased: 10, available: 9, manageHref: '/x' } } }
      : { status: 200, body: { jobs: [] } }
    return { ok: r.status < 400, status: r.status, json: async () => r.body } as Response
  })
})
afterEach(() => vi.unstubAllGlobals())

const api = makeCertApi('E1', 'tok')
function view(): El {
  rt.i = 0
  const tree = IssueBulkPanel({ api }) as El
  rt.effects.splice(0).forEach(fn => fn())
  return tree
}
function all(node: ReactNode, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach(n => all(n, out))
  else if (isValidElement<Props>(node)) { out.push(node); all(node.props.children, out) }
  return out
}
const text = (node: ReactNode): string => Array.isArray(node) ? node.map(text).join('')
  : isValidElement<Props>(node) ? text(node.props.children) : typeof node === 'string' || typeof node === 'number' ? String(node) : ''
const settle = () => new Promise(r => setTimeout(r, 0))
const click = (label: string) => (all(view()).find(e => e.type === 'button' && text(e).trim() === label)!.props.onClick as () => void)()
const dialog = () => all(view()).find(e => e.type === GenerateConfirmDialog) as ReactElement<Parameters<typeof GenerateConfirmDialog>[0]> | undefined
const posts = () => calls.filter(c => c.method !== 'GET')
/** Generation requests only — the job driver's /process calls come after a job exists. */
const started = () => posts().filter(c => !c.path.endsWith('/process'))

async function choose(...ids: string[]) {
  await settle()
  for (const id of ids) {
    const row = all(view()).find(e => e.type === 'label' && e.key === id)!
    ;(all(row).find(e => e.type === 'input')!.props.onChange as () => void)()
  }
}
const openers: [string, () => Promise<void>, { path: string; body: unknown }][] = [
  ['All confirmed', async () => click('All confirmed'), { path: '/certificates/jobs', body: { scope: 'all', certificateType: 'participation', registrationIds: null } }],
  ['Checked-in', async () => click('Checked-in'), { path: '/certificates/jobs', body: { scope: 'checked_in', certificateType: 'participation', registrationIds: null } }],
  ['Selected', async () => { click('Selected…'); await choose('r1', 'r3'); click('Generate for 2 selected') }, { path: '/certificates/jobs', body: { scope: 'selected', certificateType: 'participation', registrationIds: ['r1', 'r3'] } }],
  ['Single', async () => { click('Single…'); await choose('r2'); click('Generate certificate') }, { path: '/certificates/issue', body: { registrationId: 'r2', certificateType: 'participation' } }],
]

describe.each(openers)('%s', (_name, open, expected) => {
  it('opens the confirmation and starts nothing', async () => {
    await open(); await settle()
    expect(dialog()).toBeDefined()
    expect(posts()).toEqual([])
  })
  it('Cancel closes it and starts nothing', async () => {
    await open(); await settle()
    dialog()!.props.onCancel()
    await settle()
    expect(dialog()).toBeUndefined()
    expect(posts()).toEqual([])
  })
  it('confirming runs the existing flow exactly once, even when clicked repeatedly', async () => {
    let answer!: () => void
    const gate = new Promise<void>(r => { answer = r })
    postReply = async () => { await gate; return { status: 200, body: { success: true, created: true, job: JOB } } }
    await open(); await settle()
    const first = dialog()!
    first.props.onConfirm(); first.props.onConfirm()             // same frame
    expect(dialog()!.props.processing).toBe(true)                // busy state shown, dialog stays
    dialog()!.props.onConfirm()                                  // and after the re-render
    answer(); await settle(); await settle()
    first.props.onConfirm()                                      // a stale click after it finished
    await settle()
    expect(started()).toEqual([{ ...expected, method: 'POST' }])
    expect(dialog()).toBeUndefined()
  })
  it('a refusal is shown as before, and the organizer can confirm again', async () => {
    postReply = async () => ({ status: 402, body: { error: 'Capacity required' } })
    await open(); await settle()
    dialog()!.props.onConfirm(); await settle(); await settle()
    expect(dialog()).toBeUndefined()
    expect(all(view()).some(e => e.props.message === 'Capacity required')).toBe(true)
    expect(started()).toHaveLength(1)
    if (_name === 'Selected') click('Generate for 2 selected')   // the selection survived the refusal
    else if (_name === 'Single') click('Generate certificate')
    else click(_name)
    dialog()!.props.onConfirm(); await settle()
    expect(started()).toHaveLength(2)
  })
})

describe('what the dialog says', () => {
  const html = (request: GenerationRequest, o: Partial<Parameters<typeof GenerateConfirmDialog>[0]> = {}) =>
    renderToStaticMarkup(createElement(GenerateConfirmDialog, { request, certificateType: 'runner_up', totals: undefined, whatsapp: 'on', processing: false, onCancel() {}, onConfirm() {}, ...o }))

  it('shows scope, count and certificate type', async () => {
    click('Checked-in'); await settle()
    expect(html({ kind: 'checked_in' }, { totals: dialog()!.props.totals })).toMatch(/Checked-in registrations.*>56<.*Runner-up/)
    expect(calls.map(c => c.path)).toContain('/registrations?view=summary')   // totals only, never the roster
    expect(html({ kind: 'single', registrationId: 'r2', attendeeName: 'Person r2' })).toContain('Person r2')
  })
  it('an unknown count is never shown as a number', () => {
    expect(generationCountText({ kind: 'all' }, undefined)).toBe('Counting…')
    expect(generationCountText({ kind: 'all' }, null)).toMatch(/^Not available/)
    expect(generationCountText({ kind: 'all' }, { confirmed: 0, checkedIn: 0 })).toBe('0')
    expect(generationCountText({ kind: 'selected', registrationIds: ['a', 'b'] }, null)).toBe('2')
  })
  it('WhatsApp is described as conditional, email as not sent', () => {
    const t = generationFacts({ kind: 'all' }, 'on').join(' ')
    expect(t).toMatch(/may be sent a WhatsApp message.*only if.*opted out.*not guaranteed/)
    expect(t).toContain('No email is sent')
    // The wording stands on these facts in the code.
    const wa = readFileSync('lib/certificates/whatsapp.ts', 'utf8')
    for (const s of ['!pricing?.whatsappEnabled', '!phoneCheck.valid', 'isWhatsAppNumberOptedOut', '!funding.ok', '/certificates`']) expect(wa).toContain(s)
    const gen = readFileSync('lib/certificates/generate.ts', 'utf8')
    expect(gen.indexOf('if (existing) return')).toBeLessThan(gen.indexOf('sendCertificateWhatsApp({'))
  })
  it.each([[false, 'off', 'No WhatsApp message will be sent'], [true, 'on', 'may be sent a WhatsApp message']] as const)('each time it opens it reads the saved preference (certificate messages on = %s)', async (on, state, words) => {
    preferences = { eventWhatsApp: true, platform: { whatsapp: true }, categories: { certificateReady: on } }
    click('All confirmed')
    expect(dialog()!.props.whatsapp).toBe('unknown')             // no promise before the answer
    await settle(); await settle()
    expect(dialog()!.props.whatsapp).toBe(state)
    expect(html({ kind: 'all' }, { whatsapp: dialog()!.props.whatsapp })).toContain(words)
    expect(posts()).toEqual([])
  })
  it('the Check-in screen’s existing confirmation carries the same disclosure, on the same job engine', () => {
    const t = CHECKIN_GENERATION_FACTS.join(' ')
    expect(readFileSync('components/certificates/CertificateWhatsAppFact.tsx', 'utf8')).toContain('certificateWhatsAppFact(state)')
    expect(t).toMatch(/Existing certificates are reused and don’t trigger another message.*No email is sent/)
    const bar = readFileSync('app/(dashboard)/dashboard/check-in/operations/BulkActionBar.tsx', 'utf8')
    const action = bar.slice(bar.indexOf('const certificates = '), bar.indexOf('const sendEmail = '))
    expect(action).toContain('<CertificateWhatsAppFact eventId={eventId} />')
    expect(action).toContain('CHECKIN_GENERATION_FACTS.map(')
    expect(action).toMatch(/onConfirm: \(\) => \{ setConfirm\(null\); void run\('certs'/)   // nothing is sent before it
    expect(action.match(/certificates\/jobs`/g)).toHaveLength(1)
    expect(action).toContain("JSON.stringify({ scope: 'all' })")
  })
  it('both buttons are disabled while processing, and closing is refused', () => {
    const busy = html({ kind: 'all' }, { processing: true })
    expect(busy).toContain('Starting…')
    expect(busy.match(/<button[^>]*disabled=""/g)).toHaveLength(2)
    const onCancel = vi.fn()
    for (const processing of [true, false]) {
      const el = GenerateConfirmDialog({ request: { kind: 'all' }, certificateType: 'custom', totals: null, whatsapp: 'unknown', processing, onCancel, onConfirm() {} }) as El
      ;(el.props.onClose as () => void)()                         // Escape, backdrop and the X
      expect(onCancel).toHaveBeenCalledTimes(processing ? 0 : 1)
    }
  })
  it('claimSubmission allows one submission per opened dialog', () => {
    const ref = { current: null }, a: GenerationRequest = { kind: 'all' }
    expect([claimSubmission(ref, a), claimSubmission(ref, a), claimSubmission(ref, { kind: 'all' })]).toEqual([true, false, true])
  })
})
