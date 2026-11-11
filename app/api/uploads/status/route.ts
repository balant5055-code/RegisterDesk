// GET /api/uploads/status — RD-B5 Task 7 · may organizers / attendees upload files right now?
//
//   → { enabled: boolean, message: string | null }
//
// Public and read-only: it reveals one platform-wide boolean, nothing about any workspace. Upload
// screens use it to explain BEFORE the attendee or organizer picks a file; it is never the
// enforcement — every upload route and storage.rules decide on their own fresh read.

import { NextResponse } from 'next/server'
import { readUploadControl } from '@/lib/uploads/uploadControlServer'
import { uploadsRefusalMessage } from '@/lib/uploads/uploadControl'

export async function GET(): Promise<NextResponse> {
  const state = await readUploadControl()
  return NextResponse.json(
    { enabled: state.enabled, message: state.enabled ? null : uploadsRefusalMessage(state.status) },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
