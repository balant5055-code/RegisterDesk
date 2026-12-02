// Offline check-in storage — IndexedDB only (no localStorage).
//
// Three object stores in one DB:
//   • attendees      — the cached attendee list for the CURRENTLY selected event,
//                      keyed by ticketCode for O(1) scan lookup.
//   • checkInSyncQueue — queued offline check-in actions awaiting replay.
//   • meta           — small key/value records (the current event slug).
//
// Security model: the ATTENDEE cache only ever holds ONE event. Selecting a different
// event wipes the attendee cache (see setCurrentEvent).
//
// RD-CHECKIN-AUDIT H1 / L7 (2026-11-11) — the QUEUE is never wiped. It used to be cleared with the cache,
// so an operator who admitted people offline at Event A and then opened Event B's scanner before syncing
// silently destroyed every one of those admissions. Each queue item carries its own `eventSlug` (and, now,
// the operator who scanned it), so the queue is isolated per event by its records, not by deletion. Only
// items already confirmed by the server (`synced`) are ever pruned — `pending` and `conflict` stay until the
// server has them or an operator has seen the conflict. Signing out clears the attendee cache the same way
// and keeps the unsynced admissions for that operator's next session (clearDeviceCacheOnSignOut).

/**
 * Team Registration 2.0 · Phase 6 — a team member's OWN ticket in the offline cache. Present only when the cache
 * was built with teamMembersV2 on, and only on an entry whose ticket code belongs to a member (the leader's
 * booking code is member 1's). Everything the device needs to admit that one person offline and to say who they
 * are — never a field that would let it admit anyone else.
 */
export interface CachedMemberTicket {
  memberId:     string
  memberIndex:  number
  teamSize:     number
  teamName:     string
  role:         'leader' | 'member'
  /** The parent booking's reference (its ticket code). */
  bookingRef:   string | null
  /** The workspace the booking belongs to. */
  organizerUid: string
  /** The member's own status ('active' unless removed from the team). */
  memberStatus: string
  /** The member's own attendance when the cache was built. */
  state:        'not_checked_in' | 'checked_in' | 'legacy_group'
}

export interface CachedAttendee {
  registrationId: string
  ticketCode:     string
  attendeeName:   string
  passName:       string
  eventSlug:      string
  status:         string
  paymentStatus:  string
  checkedIn:      boolean
  checkedInAt:    string | null
  /**
   * RD-CHECKIN-BIB-01 — mirrors the field of the same name on the cache payload.
   *
   * OPTIONAL on purpose. A device holding a cache built before this field existed
   * has records without it, which read as `undefined` — and the offline gate treats
   * that as "no identifier" and refuses. Failing closed is correct here: the worst
   * outcome is an operator being told to go online, versus admitting someone with
   * no identifier or minting a duplicate that only surfaces at sync.
   */
  hasIdentifier?: boolean
  /** Team Registration 2.0 · Phase 6 — set when this ticket is one team member's own (see CachedMemberTicket). */
  member?: CachedMemberTicket
}

/**
 * `failed` is LEGACY: the old replay marked a 401 item `failed` and never retried it. Such items are
 * unsynced admissions, so the replay (lib/checkin/offlineSync.isReplayable) treats them as pending.
 */
export type QueueStatus = 'pending' | 'synced' | 'conflict' | 'failed'

export interface QueueItem {
  id?:            number          // auto-increment key
  ticketCode:     string
  registrationId: string
  attendeeName:   string
  eventSlug:      string
  /** Event name as shown to the operator when it was scanned — for the conflict list. */
  eventName?:     string
  scannedAt:      string          // ISO, when the operator scanned offline (device clock — evidence only)
  source:         string
  status:         QueueStatus
  message?:       string          // conflict / failure detail
  /** The account that scanned it — replayed under that account only (absent on items from older builds). */
  operatorUid?:   string
  /** Gap B — that operator's display name when they scanned it, so a recovery screen can name them. */
  operatorName?:  string
  attempts?:      number
  lastAttemptAt?: string
  /** The last RETRYABLE failure (network / 5xx / 429 / credential) — the item is still pending. */
  lastError?:     string
  resolvedAt?:    string
  /**
   * RD-CHECKIN-AUDIT Gap B — the server-recorded approval under which ANOTHER account may sync this item
   * (its original operator was removed). Added beside `operatorUid`, which never changes: the item still
   * says who scanned it, and the server attributes the admission to that operator.
   */
  handover?:      QueueHandover
  // ── Team Registration 2.0 · Phase 6 ───────────────────────────────────────────
  /** Per-scan key, minted on the device when it was scanned. Sent on every replay: the server recognises a
   *  retry of THIS scan (its first answer lost) and the history records it. Absent on items from older builds. */
  idempotencyKey?: string
  /** This device's id for the scanning account (offlineDb.getDeviceId) and the gate session (one gate page load). */
  deviceId?:      string
  gateSessionId?: string
  /** Set when the scan was ONE TEAM MEMBER's ticket: who, within which team and booking. Sent as a consistency
   *  check only — the server resolves the member from the ticket code, never from this. */
  memberId?:      string
  memberIndex?:   number
  teamSize?:      number
  teamName?:      string
  bookingRef?:    string | null
  organizerUid?:  string
  /** How a synced item was settled: admitted by this replay; already admitted by someone else (duplicate); or
   *  this same scan, whose first answer was lost (same_scan). */
  syncResult?:    'admitted' | 'duplicate' | 'same_scan'
}

export interface QueueHandover {
  id:          string
  /** The owner / manager who approved it — the only account that may replay the item under it. */
  approvedBy:  string
  reason:      string
  approvedAt:  string
  expiresAtMs: number
}

/**
 * PURE — the ONLY queue items that may be removed: those the server has already confirmed. A pending or
 * conflicted item is an admission the server does not have yet (or one an operator must look at), so no
 * housekeeping path — event switch, sign-out — ever deletes it.
 */
export function prunableQueueIds(items: QueueItem[]): number[] {
  return items.filter(i => i.status === 'synced' && i.id != null).map(i => i.id!)
}

const DB_NAME  = 'rd-checkin'
const DB_VER   = 2   // v2: adds the QUEUE `ticketCode` index for O(1) queued lookups
const ATTENDEES = 'attendees'
const QUEUE     = 'checkInSyncQueue'
const META      = 'meta'
const META_EVENT_KEY = 'currentEvent'
/** RD-CHECKIN-RELEASE C — the account the ATTENDEE cache on this device belongs to. */
const META_DEVICE_UID = 'deviceUid'
/**
 * Team Registration 2.0 · Phase 6 — this device's id for the CURRENT account: stable across page loads and browser
 * restarts, and cleared with the rest of the meta store on sign-out or account change (a shared gate device is not
 * a way to link one operator's session to the next). Each queued scan keeps the id it was recorded with.
 */
const META_DEVICE_ID = 'deviceId'

function hasIDB(): boolean {
  return typeof indexedDB !== 'undefined'
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(ATTENDEES)) {
        const s = db.createObjectStore(ATTENDEES, { keyPath: 'ticketCode' })
        s.createIndex('eventSlug', 'eventSlug', { unique: false })
      }
      // Queue store: create on first install, otherwise reuse the existing store
      // from the version-change transaction so missing indexes can be added.
      let q: IDBObjectStore
      if (!db.objectStoreNames.contains(QUEUE)) {
        q = db.createObjectStore(QUEUE, { keyPath: 'id', autoIncrement: true })
        q.createIndex('status', 'status', { unique: false })
        q.createIndex('eventSlug', 'eventSlug', { unique: false })
      } else {
        q = req.transaction!.objectStore(QUEUE)
      }
      // v2: index queued lookups by ticketCode (O(1) instead of full-scan).
      if (!q.indexNames.contains('ticketCode')) {
        q.createIndex('ticketCode', 'ticketCode', { unique: false })
      }
      if (!db.objectStoreNames.contains(META)) {
        db.createObjectStore(META, { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror   = () => reject(req.error)
  })
}

function tx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode)
    const r = fn(t.objectStore(store))
    r.onsuccess = () => resolve(r.result)
    r.onerror   = () => reject(r.error)
  })
}

function clearStore(db: IDBDatabase, store: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readwrite')
    const r = t.objectStore(store).clear()
    r.onsuccess = () => resolve()
    r.onerror   = () => reject(r.error)
  })
}

// ─── Event selection (security: one event at a time) ─────────────────────────

export async function getCurrentEvent(): Promise<string | null> {
  if (!hasIDB()) return null
  const db = await openDb()
  try {
    const rec = await tx<{ key: string; value: string } | undefined>(db, META, 'readonly', s => s.get(META_EVENT_KEY))
    return rec?.value ?? null
  } finally { db.close() }
}

/** Removes the queue items `prunableQueueIds` allows — synced ones only. */
async function pruneSyncedQueue(db: IDBDatabase): Promise<void> {
  const items = await tx<QueueItem[]>(db, QUEUE, 'readonly', s => s.getAll() as IDBRequest<QueueItem[]>)
  const ids = prunableQueueIds(items)
  if (ids.length === 0) return
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(QUEUE, 'readwrite')
    const s = t.objectStore(QUEUE)
    for (const id of ids) s.delete(id)
    t.oncomplete = () => resolve()
    t.onerror    = () => reject(t.error)
  })
}

/**
 * Selects the active event. If it differs from what's cached, wipes the ATTENDEE cache so no other
 * event's list lingers. The queue is kept (H1): unsynced admissions for the previous event stay pending
 * and replay with their own `eventSlug`; only server-confirmed items are pruned.
 * Returns true if the cache was wiped.
 */
export async function setCurrentEvent(eventSlug: string, operatorUid?: string | null): Promise<boolean> {
  if (!hasIDB()) return false
  const db = await openDb()
  try {
    const rec   = await tx<{ key: string; value: string } | undefined>(db, META, 'readonly', s => s.get(META_EVENT_KEY))
    const owner = await tx<{ key: string; value: string } | undefined>(db, META, 'readonly', s => s.get(META_DEVICE_UID))
    // RD-CHECKIN-RELEASE C — another account's cache is never reused, even for the same event.
    const changed = rec?.value !== eventSlug || (!!operatorUid && owner?.value !== operatorUid)
    if (changed) {
      await clearStore(db, ATTENDEES)
      await pruneSyncedQueue(db)
    }
    await tx(db, META, 'readwrite', s => s.put({ key: META_EVENT_KEY, value: eventSlug }))
    if (operatorUid) await tx(db, META, 'readwrite', s => s.put({ key: META_DEVICE_UID, value: operatorUid }))
    return changed
  } finally { db.close() }
}

/** Whether this browser already HAS the check-in database — answered without creating it. */
async function checkinDbExists(): Promise<boolean> {
  if (!hasIDB()) return false
  const list = (indexedDB as IDBFactory & { databases?: () => Promise<{ name?: string }[]> }).databases
  if (typeof list !== 'function') return false   // cannot tell without creating it; the in-page transition still clears
  try { return (await list.call(indexedDB)).some(d => d.name === DB_NAME) } catch { return false }
}

/**
 * RD-CHECKIN-RELEASE C — makes the attendee cache follow the signed-in ACCOUNT, however the session ended.
 *
 * Browser QA found the gap: the dashboard's sign-out calls signOut() and IMMEDIATELY navigates away, so the
 * in-page sign-out transition (AuthProvider) started clearing the cache and was killed by the navigation —
 * the event's attendee list (names, ticket codes) stayed on the device. Any sign-out that navigates at once
 * (header, idle expiry, revocation) had the same race.
 *
 * So the rule is checked on every page load and every account change, not only at the moment of sign-out:
 * signed out, or signed in as a DIFFERENT account than the cache was built for → attendee cache and event
 * marker cleared, the queue pruned of server-confirmed items only. Pending / conflicted scans are never
 * touched. Does nothing — and creates nothing — on a browser that never opened the check-in database.
 */
export async function reconcileDeviceAccount(uid: string | null): Promise<'absent' | 'kept' | 'cleared'> {
  if (!await checkinDbExists()) return 'absent'
  const db = await openDb()
  try {
    const owner = await tx<{ key: string; value: string } | undefined>(db, META, 'readonly', s => s.get(META_DEVICE_UID))
    if (uid !== null && owner?.value === uid) return 'kept'
    await clearStore(db, ATTENDEES)
    await clearStore(db, META)
    await pruneSyncedQueue(db)
    if (uid) await tx(db, META, 'readwrite', s => s.put({ key: META_DEVICE_UID, value: uid }))
    return 'cleared'
  } finally { db.close() }
}

/**
 * L7 — sign-out on a gate device: the attendee list (names and ticket codes of a whole event) leaves the
 * device, and the current-event marker with it. Unsynced admissions do NOT: they are kept, owned by the
 * operator who scanned them, and replay at that operator's next session. Never deletes a pending or
 * conflicted item.
 */
export async function clearDeviceCacheOnSignOut(): Promise<void> {
  if (!hasIDB()) return
  const db = await openDb()
  try {
    await clearStore(db, ATTENDEES)
    await clearStore(db, META)
    await pruneSyncedQueue(db)
  } finally { db.close() }
}

/** A random id, from the platform's CSPRNG where available. */
export function newScanId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  const b = new Uint8Array(16)
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b)
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256)
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

/** Team Registration 2.0 · Phase 6 — this device's id for the current account (see META_DEVICE_ID). */
export async function getDeviceId(): Promise<string | null> {
  if (!hasIDB()) return null
  const db = await openDb()
  try {
    const rec = await tx<{ key: string; value: string } | undefined>(db, META, 'readonly', s => s.get(META_DEVICE_ID))
    if (rec?.value) return rec.value
    const id = newScanId()
    await tx(db, META, 'readwrite', s => s.put({ key: META_DEVICE_ID, value: id }))
    return id
  } finally { db.close() }
}

// ─── Attendee cache ──────────────────────────────────────────────────────────

export async function replaceAttendees(eventSlug: string, attendees: CachedAttendee[]): Promise<void> {
  if (!hasIDB()) return
  const db = await openDb()
  try {
    await clearStore(db, ATTENDEES)
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(ATTENDEES, 'readwrite')
      const s = t.objectStore(ATTENDEES)
      for (const a of attendees) if (a.ticketCode) s.put({ ...a, eventSlug })
      t.oncomplete = () => resolve()
      t.onerror    = () => reject(t.error)
    })
  } finally { db.close() }
}

export async function getAttendee(ticketCode: string): Promise<CachedAttendee | null> {
  if (!hasIDB()) return null
  const db = await openDb()
  try {
    const rec = await tx<CachedAttendee | undefined>(db, ATTENDEES, 'readonly', s => s.get(ticketCode))
    return rec ?? null
  } finally { db.close() }
}

export async function markLocalCheckedIn(ticketCode: string, atISO: string): Promise<void> {
  if (!hasIDB()) return
  const db = await openDb()
  try {
    const rec = await tx<CachedAttendee | undefined>(db, ATTENDEES, 'readonly', s => s.get(ticketCode))
    // Phase 6 — a member's own entry records THAT member as in; nobody else's entry is touched.
    if (rec) await tx(db, ATTENDEES, 'readwrite', s => s.put({
      ...rec, checkedIn: true, checkedInAt: atISO, ...(rec.member ? { member: { ...rec.member, state: 'checked_in' as const } } : {}),
    }))
  } finally { db.close() }
}

export async function countAttendees(): Promise<number> {
  if (!hasIDB()) return 0
  const db = await openDb()
  try { return await tx<number>(db, ATTENDEES, 'readonly', s => s.count()) }
  finally { db.close() }
}

// ─── Sync queue ──────────────────────────────────────────────────────────────

export async function enqueue(item: Omit<QueueItem, 'id'>): Promise<number> {
  if (!hasIDB()) return -1
  const db = await openDb()
  try { return await tx<number>(db, QUEUE, 'readwrite', s => s.add(item) as IDBRequest<number>) }
  finally { db.close() }
}

export async function getQueue(): Promise<QueueItem[]> {
  if (!hasIDB()) return []
  const db = await openDb()
  try { return await tx<QueueItem[]>(db, QUEUE, 'readonly', s => s.getAll() as IDBRequest<QueueItem[]>) }
  finally { db.close() }
}

/** Queue items in a given status, fetched via the `status` index (no full scan). */
export async function getQueueByStatus(status: QueueStatus): Promise<QueueItem[]> {
  if (!hasIDB()) return []
  const db = await openDb()
  try {
    return await tx<QueueItem[]>(db, QUEUE, 'readonly',
      s => s.index('status').getAll(IDBKeyRange.only(status)) as IDBRequest<QueueItem[]>)
  } finally { db.close() }
}

export async function updateQueueItem(id: number, patch: Partial<QueueItem>): Promise<void> {
  if (!hasIDB()) return
  const db = await openDb()
  try {
    const rec = await tx<QueueItem | undefined>(db, QUEUE, 'readonly', s => s.get(id))
    if (rec) await tx(db, QUEUE, 'readwrite', s => s.put({ ...rec, ...patch, id }))
  } finally { db.close() }
}

/**
 * Gap B — attaches an approved handover to exactly these queue items, in one IndexedDB transaction. An item
 * that has meanwhile been synced, or that belongs to a different original operator, is left untouched —
 * `operatorUid` itself is never rewritten (and never added to a legacy item).
 */
export async function stampHandover(ids: number[], originalOperatorUid: string | null, handover: QueueHandover): Promise<number> {
  if (!hasIDB() || ids.length === 0) return 0
  const db = await openDb()
  try {
    return await new Promise<number>((resolve, reject) => {
      const t = db.transaction(QUEUE, 'readwrite')
      const s = t.objectStore(QUEUE)
      let stamped = 0
      for (const id of ids) {
        const r = s.get(id)
        r.onsuccess = () => {
          const rec = r.result as QueueItem | undefined
          // null = a legacy (unattributed) approval: it may only ever cover items that name NO operator.
          if (!rec || rec.status === 'synced' || (rec.operatorUid ?? null) !== originalOperatorUid) return
          s.put({ ...rec, id, handover, status: 'pending', message: undefined })
          stamped++
        }
      }
      t.oncomplete = () => resolve(stamped)
      t.onerror    = () => reject(t.error)
    })
  } finally { db.close() }
}

/** Count of queue items in a status, via the `status` index (no full scan). */
export async function countByStatus(status: QueueStatus): Promise<number> {
  if (!hasIDB()) return 0
  const db = await openDb()
  try {
    return await tx<number>(db, QUEUE, 'readonly',
      s => s.index('status').count(IDBKeyRange.only(status)))
  } finally { db.close() }
}

export async function countPending(): Promise<number> {
  return countByStatus('pending')
}

/**
 * Has the attendee already been recorded as checked-in in any queued item?
 * Uses the `ticketCode` index so this is O(matches) instead of a full queue scan
 * (called on every offline scan).
 */
export async function isQueued(ticketCode: string): Promise<boolean> {
  if (!hasIDB()) return false
  const db = await openDb()
  try {
    const items = await tx<QueueItem[]>(db, QUEUE, 'readonly',
      s => s.index('ticketCode').getAll(IDBKeyRange.only(ticketCode)) as IDBRequest<QueueItem[]>)
    return items.some(i => i.status === 'pending' || i.status === 'synced')
  } finally { db.close() }
}
