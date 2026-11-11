// PL-A3 · P1-03 — the Razorpay webhook event subscriptions the launch checklist requires are EXACTLY the events the two
// routes dispatch. Source contracts (no SDK, no network): a handler added or removed without the checklist following it —
// or the checklist listing an event nothing handles — fails here.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const REG = read('app/api/webhooks/razorpay/route.ts')
const DON = read('app/api/razorpay/webhook/route.ts')
const POLICY = read('lib/disputes/disputePolicy.ts')
const CHECKLIST = read('docs/LAUNCH_CHECKLIST.md')

const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort()
const handler = (src: string) => src.slice(src.indexOf('export async function POST('))

/** Events the registration route dispatches: its explicit comparisons + the dispute policy's event table. */
function registrationEvents(): string[] {
  const post = handler(REG)
  const direct = [...post.matchAll(/eventType [!=]== '([a-z_.]+)'/g)].map(m => m[1])
  const table = POLICY.slice(POLICY.indexOf('const EVENT_ACTION'), POLICY.indexOf('export const isDisputeEvent'))
  const disputes = [...table.matchAll(/'(payment\.dispute\.[a-z_]+)':/g)].map(m => m[1])
  expect(post).toContain('if (isDisputeEvent(eventType))')
  return sorted([...direct, ...disputes])
}
/** Events the donation route dispatches (its switch). */
const donationEvents = () => sorted([...handler(DON).matchAll(/case '([a-z_.]+)':/g)].map(m => m[1]))

/** The backticked event names in the first column of a checklist table under `heading`, up to the next bold heading. */
function checklistEvents(heading: string): string[] {
  const start = CHECKLIST.indexOf(heading)
  expect(start, heading).toBeGreaterThan(-1)
  const rest = CHECKLIST.slice(start + heading.length)
  const end = rest.search(/\n\*\*[A-Z0-9]/)
  const block = end < 0 ? rest : rest.slice(0, end)
  return sorted([...block.matchAll(/^\| `([a-z_.]+)` \|/gm)].map(m => m[1]))
}

describe('PL-A3 · Razorpay webhook event matrix', () => {
  it('the registration endpoint handles exactly the 11 documented events', () => {
    expect(registrationEvents()).toEqual(sorted([
      'payment.captured', 'payment.failed', 'refund.created', 'refund.processed', 'refund.failed',
      'payment.dispute.created', 'payment.dispute.under_review', 'payment.dispute.action_required',
      'payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed',
    ]))
  })
  it('the donation endpoint handles exactly the 4 documented events', () => {
    expect(donationEvents()).toEqual(sorted(['payment.captured', 'payment.failed', 'refund.processed', 'refund.failed']))
  })
  it('launch checklist 2.6 table A == the registration route; table B == the donation route', () => {
    expect(checklistEvents('**A. `https://<production-domain>/api/webhooks/razorpay`**')).toEqual(registrationEvents())
    expect(checklistEvents('**B. `https://<production-domain>/api/razorpay/webhook`**')).toEqual(donationEvents())
  })
  it('checklist item 2.6 no longer lists only three events', () => {
    const row = CHECKLIST.split('\n').find(l => l.startsWith('| 2.6 |'))!
    expect(row).not.toMatch(/`payment\.captured`, `payment\.failed`, `refund\.processed` \|/)
    expect(row).toMatch(/per endpoint/)
  })

  it('both routes verify the signature on the RAW body before parsing or dispatching anything', () => {
    for (const [src, raw] of [[REG, 'await req.text()'], [DON, 'await req.arrayBuffer()']] as const) {
      const post = handler(src)
      const rawAt = post.indexOf(raw), sigAt = post.indexOf('verifyWebhookSignature(rawBody'), parseAt = post.indexOf('JSON.parse(')
      expect(rawAt).toBeGreaterThan(-1)
      expect(rawAt).toBeLessThan(sigAt)
      expect(sigAt).toBeLessThan(parseAt)
      expect(post.slice(sigAt, parseAt)).toMatch(/status: 400/)
    }
  })
  it('both routes take the secret from RAZORPAY_WEBHOOK_SECRET (one value for both dashboard webhooks)', () => {
    expect(read('lib/payments/providers/razorpayAdapter.ts')).toMatch(/createHmac\('sha256', RAZORPAY_WEBHOOK_SECRET\)/)
    expect(DON).toMatch(/createHmac\('sha256', RAZORPAY_WEBHOOK_SECRET\)/)
    expect(read('lib/razorpay/client.ts')).toMatch(/required\('RAZORPAY_WEBHOOK_SECRET'/)
  })
  it('unsupported events are acknowledged without any processing', () => {
    // registration: every non-matching event returns 200 before the payment.captured path
    expect(handler(REG)).toMatch(/if \(eventType !== 'payment\.captured'\) \{\n\s+return NextResponse\.json\(\{ received: true \}\)/)
    // donation: the switch's default records `skipped`
    expect(handler(DON)).toMatch(/default: \{[\s\S]{0,200}result: 'skipped', detail: `unhandled_event_type:\$\{eventType\}`/)
  })
})
