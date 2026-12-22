// GET /api/admin/certificate-replacements?status=pending|approved|rejected|used
// Super Admin only: organizers' requests for the 3rd design replacement of a certificate (lib/certificates/replacementRequests).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listDesignReplacementRequests } from '@/lib/certificates/replacementRequests'
import type { DesignRequestStatus } from '@/lib/certificates/designAllowance'

const NO_STORE = { 'Cache-Control': 'no-store' }
const STATUSES = new Set<DesignRequestStatus>(['pending', 'approved', 'rejected', 'used'])

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const s = req.nextUrl.searchParams.get('status') as DesignRequestStatus | null
  const rows = await listDesignReplacementRequests(s && STATUSES.has(s) ? s : null)
  return NextResponse.json({ rows }, { headers: NO_STORE })
}
