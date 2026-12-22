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

const rt = vi.hoisted(() => ({ cells: [] as unknown[], i: 0, effects: [] as (() => unknown)[] }))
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
    // On mount, then whenever a dependency changed — with the previous run cleaned up first, as React does.
    useEffect: (fn: () => (() => void) | void, deps: unknown[]) => {
      const c = rt.cells[cell(() => ({}))] as { deps?: unknown[]; clean?: (() => void) | void }
      if (c.deps && c.deps.every((d, i) => Object.is(d, deps[i]))) return
      c.deps = deps
      rt.effects.push(() => { c.clean?.(); c.clean = fn() })
    },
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
import { CHECKIN_GENERATION_FACTS, GENERATION_IN_PROGRESS_MESSAGE, NOTHING_IS_SENT_FACT, claimSubmission, generationCountText, generationFacts, type GenerationRequest } from '@/lib/certificates/generationConfirm'
import { validateJobCreate } from '@/lib/certificates/validation'

type Props = Record<string, unknown> & { children?: ReactNode }
type El = ReactElement<Props>

const calls: { path: string; method: string; body: unknown }[] = []
let postReply: () => Promise<{ status: number; body: unknown }>
/** The server's count for the confirmation (POST …/jobs with dryRun). Not a generation request. */
let quoteReply: () => Promise<{ status: number; body: unknown }>
const QUOTE = { available: 9, selected: 4, alreadyIssued: 1, toGenerate: 3, exact: true }
let jobsList: object[] = []
let processReply: () => Promise<{ status: number; body: unknown }>
let preferences: object = {}
const JOB = { jobId: 'J1', status: 'completed', scope: 'all', counts: { total: 3, processed: 3, succeeded: 3, failed: 0 } }
const people = ['r1', 'r2', 'r3'].map(id => ({ registrationId: id, name: `Person ${id}`, ticketCode: `T-${id}`, passName: '', group: 'eligible', certificateType: 'participation', program: null, templateId: 'T1', otherTypes: [] }))
const DESIGN = { templateId: 'T1', name: 'Classic', versionId: 'T1_v1', version: 1, certificateType: 'participation', count: 3, issues: [] }
let review: object = {}
const TEMPLATE = { templateId: 'T1', name: 'Classic', isActive: true, layout: { elements: [{ id: 'n', type: 'text', content: '{{participantName}}', x: 0.5, y: 0.5, zIndex: 1, fontFamily: 'helvetica', fontSizeFrac: 0.05, weight: 'normal', color: '#111111', align: 'center' }] } }

beforeEach(() => {
  rt.cells = []; rt.i = 0; rt.effects = []; calls.length = 0; preferences = {}
  review = { blocked: null, hasPrograms: false, emailsOn: true, designs: [DESIGN], summary: { exact: true, registrations: 4, holdOtherType: 0, groups: { eligible: 3, already_issued: 1 } } }
  postReply = async () => ({ status: 200, body: { success: true, created: true, job: JOB } })
  quoteReply = async () => ({ status: 200, body: { quote: QUOTE } })
  jobsList = []
  processReply = async () => ({ status: 200, body: { result: { done: true }, job: JOB } })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = String(url).replace('/api/organizer/events/E1', ''), method = init?.method ?? 'GET'
    calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : null })
    const r = path.endsWith('/process') ? await processReply()
      : method === 'POST' && init?.body && JSON.parse(String(init.body)).dryRun ? await quoteReply()
      : method === 'POST' ? await postReply()
      : path === '/whatsapp-preferences' ? { status: 200, body: preferences }
      : path.startsWith('/registrations') ? { status: 200, body: { registrations: [], stats: { confirmed: 1234, checkedIn: 56 } } }
      : path.includes('/eligibility?') ? { status: 200, body: path.includes('list=1') ? { rows: people, nextCursor: null } : review }
      : path.endsWith('/templates') ? { status: 200, body: { templates: [TEMPLATE] } }
      : path.endsWith('/stats') ? { status: 200, body: { certificateCapacity: { state: 'available', purchased: 10, available: 9, manageHref: '/x' } } }
      : { status: 200, body: { jobs: jobsList } }
    return { ok: r.status < 400, status: r.status, json: async () => r.body } as Response
  })
})
afterEach(() => vi.unstubAllGlobals())

const api = makeCertApi('E1', 'tok')
const onNav = vi.fn()
function view(): El {
  rt.i = 0
  const tree = IssueBulkPanel({ api, eventId: 'E1', onNav }) as El
  rt.effects.splice(0).forEach(fn => fn())
  return tree
}
/** The guided step components are found by name and used through the props the panel gives them. */
const part = (name: string) => all(view()).find(e => typeof e.type === 'function' && (e.type as { name: string }).name === name)
const goTo = (step: string) => (part('Stepper')!.props.onStep as (s: string) => void)(step)
/** Opens the Generate step with the design approved, as an organizer who went through the steps. */
async function ready() {
  view(); await settle(); await settle()
  goTo('approve'); view(); await settle(); await settle()
  ;(part('ApproveStep')!.props.onApprove as (v: string[]) => void)(['T1_v1'])
  goTo('generate'); view(); await settle()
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
/** Requests that could change something. The confirmation's count (dryRun) reads only. */
const posts = () => calls.filter(c => c.method !== 'GET' && !(c.body as { dryRun?: boolean } | null)?.dryRun)
const quotes = () => calls.filter(c => (c.body as { dryRun?: boolean } | null)?.dryRun)
/** Generation requests only — the job driver's /process calls come after a job exists. */
const started = () => posts().filter(c => !c.path.endsWith('/process'))

async function choose(...ids: string[]) {
  await settle()
  for (const id of ids) {
    const row = all(view()).find(e => e.type === 'label' && e.key === id)!
    const input = all(row).find(e => e.type === 'input')!
    if (!input.props.checked) (input.props.onChange as () => void)()
  }
}
/** Sent with every run: whether programs decide, and the design version approved in the preview. */
const APPROVED = { applyPrograms: true, approvedVersionIds: ['T1_v1'] }
const openers: [string, () => Promise<void>, { path: string; body: unknown }][] = [
  ['All confirmed', async () => click('All confirmed'), { path: '/certificates/jobs', body: { scope: 'all', certificateType: 'participation', registrationIds: null, ...APPROVED } }],
  ['Checked-in', async () => click('Checked-in'), { path: '/certificates/jobs', body: { scope: 'checked_in', certificateType: 'participation', registrationIds: null, ...APPROVED } }],
  ['Selected', async () => { click('Selected…'); await choose('r1', 'r3'); click('Generate for 2 selected') }, { path: '/certificates/jobs', body: { scope: 'selected', certificateType: 'participation', registrationIds: ['r1', 'r3'], ...APPROVED } }],
  ['Single', async () => { click('Single…'); await choose('r2'); click('Generate certificate') }, { path: '/certificates/issue', body: { registrationId: 'r2', certificateType: 'participation', ...APPROVED } }],
]

describe.each(openers)('%s', (_name, open, expected) => {
  beforeEach(ready)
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
    first.props.onConfirm({}); first.props.onConfirm({})             // same frame
    expect(dialog()!.props.processing).toBe(true)                // busy state shown, dialog stays
    dialog()!.props.onConfirm({})                                  // and after the re-render
    answer(); await settle(); await settle()
    first.props.onConfirm({})                                      // a stale click after it finished
    await settle()
    expect(started()).toEqual([{ ...expected, method: 'POST' }])
    expect(dialog()).toBeUndefined()
  })
  it('CERT-P4 · there is no WhatsApp choice: the request asks for no message, and nothing is saved', async () => {
    await open(); await settle(); await settle()
    expect(dialog()!.props).not.toHaveProperty('sendWhatsApp')
    expect(renderToStaticMarkup(createElement(GenerateConfirmDialog, dialog()!.props))).not.toContain('role="switch"')
    dialog()!.props.onConfirm({}); await settle(); await settle()
    expect(started()).toHaveLength(1)
    expect(JSON.stringify(started()[0].body)).not.toMatch(/sendWhatsApp|deliver/)
    expect(calls.filter(c => c.method === 'PUT' || c.method === 'PATCH')).toEqual([])
    expect(calls.some(c => c.path.includes('/delivery') || c.path.includes('/email-jobs'))).toBe(false)   // delivery is never started
  })
  it('a refusal is shown as before, and the organizer can confirm again', async () => {
    postReply = async () => ({ status: 402, body: { error: 'Capacity required' } })
    await open(); await settle()
    dialog()!.props.onConfirm({}); await settle(); await settle()
    expect(dialog()).toBeUndefined()
    expect(all(view()).some(e => e.props.message === 'Capacity required')).toBe(true)
    expect(started()).toHaveLength(1)
    if (_name === 'Selected') click('Generate for 2 selected')   // the selection survived the refusal
    else if (_name === 'Single') click('Generate certificate')
    else click(_name)
    dialog()!.props.onConfirm({}); await settle()
    expect(started()).toHaveLength(2)
  })
})

describe('the guided flow', () => {
  const generateButtons = () => all(view()).filter(e => e.type === 'button' && ['All confirmed', 'Checked-in', 'Selected…', 'Single…'].includes(text(e).trim()))
  const walk = async () => { for (const s of ['template', 'participants', 'approve', 'generate', 'deliver', 'allowance', 'deliver']) { goTo(s); view(); await settle(); await settle() } }

  it('walking through every step reads only: nothing is generated, emailed, messaged or saved', async () => {
    view(); await settle(); await walk()
    expect(posts()).toEqual([])
    expect(quotes()).toEqual([])
    expect(calls.filter(c => c.path.includes('/eligibility?'))).toHaveLength(1)     // read once, when first needed
    expect(calls.some(c => c.path.includes('all=true'))).toBe(false)                 // never the whole roster
  })
  it('generation stays locked until the design is approved, and says where to go', async () => {
    view(); await settle(); goTo('generate'); view(); await settle(); await settle()
    expect(generateButtons().map(b => b.props.disabled)).toEqual([true, true, true, true])
    expect(text(view())).toContain('approve the design first')
    await ready()
    expect(generateButtons().map(b => b.props.disabled)).toEqual([false, false, false, false])
  })
  it('a design that changed after approval sends the organizer back to approve the new one', async () => {
    await ready()
    postReply = async () => ({ status: 409, body: { error: 'The design changed', code: 'DESIGN_NOT_APPROVED' } })
    click('All confirmed'); await settle()
    dialog()!.props.onConfirm({}); await settle(); await settle()
    expect(part('ApproveStep')).toBeDefined()
    expect(part('ApproveStep')!.props.approved).toEqual([])
  })
  it('another type or scope forgets the hand-made selection and checks again', async () => {
    await ready(); goTo('participants'); view()
    ;(part('ParticipantsStep')!.props.onToggle as (id: string) => void)('r1')
    expect([...(part('ParticipantsStep')!.props.chosen as Set<string>)]).toEqual(['r1'])
    ;(part('ParticipantsStep')!.props.onQuery as (p: object) => void)({ type: 'winner' })
    expect(part('ParticipantsStep')!.props).toMatchObject({ review: undefined })
    expect((part('ParticipantsStep')!.props.chosen as Set<string>).size).toBe(0)
    await settle()
    expect(calls.filter(c => c.path.includes('/eligibility?')).map(c => new URLSearchParams(c.path.split('?')[1]).get('type'))).toEqual(['participation', 'winner'])
  })
  it('a selection made in the Participants step is the one generated', async () => {
    await ready(); goTo('participants'); view()
    ;(part('ParticipantsStep')!.props.onToggle as (id: string) => void)('r2')
    goTo('generate'); click('Selected…'); await settle(); click('Generate for 1 selected'); await settle()
    dialog()!.props.onConfirm({}); await settle()
    expect(started()[0].body).toMatchObject({ scope: 'selected', registrationIds: ['r2'] })
  })
  it('the confirmation shows the server\'s count: credits, people, already issued, to consume, remaining', async () => {
    await ready(); click('All confirmed'); await settle()
    expect(dialog()!.props.quote).toEqual(QUOTE)
    expect(quotes().map(c => c.body)).toEqual([{ scope: 'all', certificateType: 'participation', registrationIds: null, ...APPROVED, dryRun: true }])
    const shown = renderToStaticMarkup(createElement(GenerateConfirmDialog, dialog()!.props))
    expect(shown).toMatch(/Available credits.*>9<.*Eligible attendees selected.*>4<.*Already issued.*>1<.*Credits to consume.*>3<.*Remaining after generation.*>6</)
    expect(shown).toContain('Generating these certificates will consume 3 credits. Please review before continuing.')
    expect(shown).toContain('Yes, generate')
  })
  it('with fewer credits than people it shows the shortage and offers only the existing “Generate X now”', () => {
    const onConfirm = vi.fn()
    const props = { request: { kind: 'all' }, certificateType: 'participation', templateName: 'T', processing: false, onCancel() {}, onConfirm,
      quote: { available: 5, selected: 55, alreadyIssued: 0, toGenerate: 55, exact: true } } as never
    const shown = renderToStaticMarkup(createElement(GenerateConfirmDialog, props))
    expect(shown).toMatch(/Available credits.*>5<.*Eligible certificates requested.*>55<.*Credit shortage.*>50</)
    expect(shown).toContain('More certificate credits are required.')
    expect(shown).toContain('Generate 5 now')
    const footer = (GenerateConfirmDialog(props) as El).props.footer as El
    ;(all(footer).find(e => e.props['data-testid'] === 'generation-confirm')!.props.onClick as () => void)()
    expect(onConfirm).toHaveBeenCalledWith({ limitToCredits: true })
  })
  it('the last step sends nothing by itself; it links to Recipients', async () => {
    await ready(); goTo('deliver'); view(); await settle()
    ;(part('DeliverStep')!.props.onRecipients as () => void)()
    expect(onNav).toHaveBeenCalledWith('recipients')
    expect(posts()).toEqual([])
  })
})

describe('what the dialog says', () => {
  beforeEach(ready)
  const html = (request: GenerationRequest, o: Partial<Parameters<typeof GenerateConfirmDialog>[0]> = {}) =>
    renderToStaticMarkup(createElement(GenerateConfirmDialog, { request, certificateType: 'runner_up', quote: undefined, processing: false, onCancel() {}, onConfirm() {}, ...o }))

  it('shows scope, count and certificate type', async () => {
    click('Checked-in'); await settle()
    expect(html({ kind: 'checked_in' }, { quote: dialog()!.props.quote })).toMatch(/Checked-in registrations.*Runner-up.*Eligible attendees selected.*>4</)
    expect(quotes().map(c => (c.body as { scope: string }).scope)).toEqual(['checked_in'])   // counted on the server
    expect(calls.some(c => c.path.includes('all=true'))).toBe(false)                          // never the roster
    expect(html({ kind: 'single', registrationId: 'r2', attendeeName: 'Person r2' })).toContain('Person r2')
  })
  it('an unknown count is never shown as a number', () => {
    expect(generationCountText({ kind: 'all' }, undefined)).toBe('Counting…')
    expect(generationCountText({ kind: 'all' }, null)).toMatch(/^Not available/)
    expect(generationCountText({ kind: 'all' }, { confirmed: 0, checkedIn: 0 })).toBe('0')
    expect(generationCountText({ kind: 'selected', registrationIds: ['a', 'b'] }, null)).toBe('2')
  })
  it('CERT-P4 · it says plainly that nothing is sent, by email or WhatsApp', () => {
    for (const programs of [false, true]) {
      const t = generationFacts({ kind: 'all' }, programs).join(' ')
      expect(t).toContain(NOTHING_IS_SENT_FACT)
      expect(t).not.toMatch(/may be sent|will receive/)
    }
    expect(NOTHING_IS_SENT_FACT).toMatch(/Nothing is sent.*Not sent.*confirm a delivery/)
    const t = html({ kind: 'all' })
    expect(t).toContain('Nothing is sent')
    expect(t).not.toContain('Send certificate WhatsApp notification')
    expect(t).not.toContain('role="switch"')
    // and generating has no way to send: the engine calls no sender
    const gen = readFileSync('lib/certificates/generate.ts', 'utf8')
    expect(gen).not.toMatch(/sendCertificateWhatsApp|emailCertificate\(|sendWhatsApp/)
  })
  it('opening it reads no WhatsApp setting and promises no message', async () => {
    click('All confirmed'); await settle(); await settle()
    expect(calls.some(c => c.path.includes('whatsapp-preferences'))).toBe(false)
    expect(posts()).toEqual([])
  })
  it('the Check-in screen’s confirmation says the same, on the same job engine, and asks for no message', () => {
    expect(CHECKIN_GENERATION_FACTS).toContain(NOTHING_IS_SENT_FACT)
    const bar = readFileSync('app/(dashboard)/dashboard/check-in/operations/BulkActionBar.tsx', 'utf8')
    const action = bar.slice(bar.indexOf('const certificates = '), bar.indexOf('const sendEmail = '))
    expect(action).not.toMatch(/WhatsApp|sendWhatsApp/)
    expect(action).toContain('onConfirm: () => startCertificates({}),')
    expect(action.match(/certificates\/jobs`/g)).toHaveLength(1)
    expect(action).toContain("JSON.stringify({ scope: 'all', ...accepted })")
  })
  it('the server takes no message choice from a generation request', () => {
    const r = validateJobCreate({ scope: 'all', sendWhatsApp: true })
    expect(r.ok && r.value).not.toHaveProperty('sendWhatsApp')
    expect(readFileSync('app/api/organizer/events/[eventId]/certificates/issue/route.ts', 'utf8')).not.toContain('sendWhatsApp')
  })
  it('both buttons are disabled while processing, and closing is refused', () => {
    const busy = html({ kind: 'all' }, { processing: true })
    expect(busy).toContain('Starting…')
    expect(busy.match(/<button[^>]*disabled=""/g)).toHaveLength(2)                  // Cancel and Yes
    const onCancel = vi.fn()
    for (const processing of [true, false]) {
      const el = GenerateConfirmDialog({ request: { kind: 'all' }, certificateType: 'custom', quote: null, processing, onCancel, onConfirm() {} }) as El
      ;(el.props.onClose as () => void)()                         // Escape, backdrop and the X
      expect(onCancel).toHaveBeenCalledTimes(processing ? 0 : 1)
    }
  })
  it('claimSubmission allows one submission per opened dialog', () => {
    const ref = { current: null }, a: GenerationRequest = { kind: 'all' }
    expect([claimSubmission(ref, a), claimSubmission(ref, a), claimSubmission(ref, { kind: 'all' })]).toEqual([true, false, true])
  })
})

// RD-CERT-GEN-SAFETY — one generation at a time per event, and the server's count in the confirmation.
describe('one generation at a time', () => {
  const ACTIVE = { ...JOB, jobId: 'J2', status: 'processing', counts: { total: 10, processed: 4, succeeded: 4, failed: 0 }, results: { created: 3, alreadyIssued: 1 } }
  const DONE = { ...ACTIVE, status: 'completed', counts: { total: 10, processed: 10, succeeded: 10, failed: 0 }, results: { created: 8, alreadyIssued: 1, failed: 1, creditsReturned: 1, creditsRemaining: 1 } }
  const IN_PROGRESS = { status: 409, body: { error: GENERATION_IN_PROGRESS_MESSAGE, code: 'GENERATION_IN_PROGRESS', job: ACTIVE } }
  const generateButtons = () => all(view()).filter(e => e.type === 'button' && ['All confirmed', 'Checked-in', 'Selected…', 'Single…'].includes(text(e).trim()))
  const byTestId = (id: string) => all(view()).find(e => e.props['data-testid'] === id)
  const never = () => new Promise<never>(() => {})

  it('a run found on the server (reload, another tab) locks all four options, shows its progress, and is followed to the end', async () => {
    jobsList = [ACTIVE]
    let finish!: () => void
    const gate = new Promise<void>(r => { finish = r })
    processReply = async () => { await gate; return { status: 200, body: { result: { done: true }, job: DONE } } }
    await ready(); view(); await settle()
    expect(generateButtons().map(b => b.props.disabled)).toEqual([true, true, true, true])
    const panel = text(byTestId('generation-running'))
    expect(panel).toContain(GENERATION_IN_PROGRESS_MESSAGE)
    expect(panel).toMatch(/Status.*Processing.*Progress.*40%.*Total selected.*10.*Successfully issued.*3.*Failed.*0.*Remaining.*6.*Credits consumed.*3.*Current available credits.*9/)
    expect(calls.filter(c => c.path.endsWith('/process'))).toHaveLength(1)     // followed from this tab, once
    expect(started()).toEqual([])                                               // and nothing new started
    jobsList = [DONE]; finish(); await settle(); await settle(); view(); await settle()
    expect(byTestId('generation-running')).toBeUndefined()
    expect(generateButtons().map(b => b.props.disabled)).toEqual([false, false, false, false])   // available again
    expect(text(view())).toContain('Partly completed: 8 generated, 1 already issued or skipped, 1 failed. 8 credits consumed, 1 returned for failed certificates, 1 remaining.')
  })
  it('while a run is known, the options do not even open a confirmation', async () => {
    jobsList = [ACTIVE]; processReply = never
    await ready(); view(); await settle()
    click('All confirmed'); await settle()
    expect(dialog()).toBeUndefined()
    expect(quotes()).toEqual([])
    expect(all(view()).some(e => e.props.message === GENERATION_IN_PROGRESS_MESSAGE)).toBe(true)
  })
  it('another tab started one meanwhile: the server answers with it, nothing new starts, and it is followed', async () => {
    await ready()
    jobsList = [ACTIVE]; processReply = never
    postReply = async () => IN_PROGRESS
    click('All confirmed'); await settle()
    dialog()!.props.onConfirm({}); await settle(); await settle(); view(); await settle()
    expect(dialog()).toBeUndefined()
    expect(started()).toHaveLength(1)
    expect(all(view()).some(e => e.props.message === GENERATION_IN_PROGRESS_MESSAGE)).toBe(true)
    expect(generateButtons().map(b => b.props.disabled)).toEqual([true, true, true, true])
    expect(byTestId('generation-running')).toBeDefined()
  })
  it('the count itself can say a run is going: the confirmation closes and nothing starts', async () => {
    await ready()
    quoteReply = async () => IN_PROGRESS
    click('Checked-in'); await settle(); await settle()
    expect(dialog()).toBeUndefined()
    expect(posts()).toEqual([])
    expect(all(view()).some(e => e.props.message === GENERATION_IN_PROGRESS_MESSAGE)).toBe(true)
  })
  it('Selected and Single are counted for exactly the people chosen', async () => {
    await ready()
    click('Selected…'); await choose('r1', 'r3'); click('Generate for 2 selected'); await settle()
    dialog()!.props.onCancel(); await settle()
    click('Single…'); await choose('r2'); click('Generate certificate'); await settle()
    expect(quotes().map(c => c.body)).toEqual([
      { scope: 'selected', certificateType: 'participation', registrationIds: ['r1', 'r3'], ...APPROVED, dryRun: true },
      { scope: 'single', certificateType: 'participation', registrationIds: ['r2'], ...APPROVED, dryRun: true },
    ])
    expect(posts()).toEqual([])
  })
  it('when everyone already has one it says so, and the confirmation cannot start a run', async () => {
    review = { ...review, summary: { exact: true, registrations: 4, holdOtherType: 0, groups: { eligible: 0, already_issued: 4 } } }
    quoteReply = async () => ({ status: 200, body: { quote: { available: 9, selected: 4, alreadyIssued: 4, toGenerate: 0, exact: true } } })
    await ready()
    expect(text(byTestId('generation-nothing-new'))).toContain('There are no new certificates to generate')
    click('All confirmed'); await settle()
    const shown = renderToStaticMarkup(createElement(GenerateConfirmDialog, dialog()!.props))
    expect(shown).toContain('Nothing new to generate')
    expect(shown).toMatch(/data-testid="generation-confirm"[^>]*disabled=""|disabled=""[^>]*data-testid="generation-confirm"/)
  })
  it('while the count is loading the confirmation cannot be accepted', () => {
    const shown = renderToStaticMarkup(createElement(GenerateConfirmDialog, { request: { kind: 'all' }, certificateType: 'participation', quote: undefined, processing: false, onCancel() {}, onConfirm() {} }))
    expect(shown).toContain('Checking credits and attendees…')
    expect(shown).toMatch(/disabled=""[^>]*data-testid="generation-confirm"|data-testid="generation-confirm"[^>]*disabled=""/)
  })
  it('one person cannot be generated in part: a shortage for Single offers no partial run', () => {
    const shown = renderToStaticMarkup(createElement(GenerateConfirmDialog, { request: { kind: 'single', registrationId: 'r', attendeeName: 'A' }, certificateType: 'participation',
      quote: { available: 1, selected: 3, alreadyIssued: 0, toGenerate: 3, exact: true }, processing: false, onCancel() {}, onConfirm() {} }))
    expect(shown).toContain('More credits needed')
    expect(shown).not.toContain('now</button>')
  })
})
