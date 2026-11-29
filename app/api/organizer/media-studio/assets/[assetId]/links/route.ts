// GET /api/organizer/media-studio/assets/[assetId]/links
//
// Photos V1 · PH-14 / PH-15 — the two LARGE links for ONE photo, resolved on demand:
//   downloadUrl  the stored master (original → medium → thumbnail, the largest that exists)
//   previewUrl   the detail drawer's large preview (medium → original → thumbnail)
//
// The gallery list deliberately signs only the tile thumbnail for sixty photos a page; resolving
// these for every tile would double its signing work. They are fetched for one photo, when the
// organizer downloads it or opens it.
//
// Same rules as every organizer surface: the caller's workspace must own the photo, it must be
// READY, and visibility decides the URL exactly as for the tile (`resolveAssetRenditionUrl` —
// confirmation-aware; a PRIVATE photo has no URL, as before).

import { NextRequest, NextResponse } from 'next/server'
import { authorizeMedia } from '@/features/media-studio/services/authorize'
import { getOwnedAsset } from '@/features/media-studio/repositories/assetRepo'
import { resolveAssetRenditionUrl } from '@/features/media-studio/services/uploadService'

type Params = { params: Promise<{ assetId: string }> }

export interface AssetLinksResponse {
  downloadUrl: string | null
  previewUrl:  string | null
  filename:    string | null
}

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeMedia(req)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })

  const { assetId } = await params
  const asset = await getOwnedAsset(assetId, authz.workspaceUid)
  if (!asset || asset.status !== 'ready') {
    return NextResponse.json({ error: 'Photo not found' }, { status: 404 })
  }

  const [downloadUrl, previewUrl] = await Promise.all([
    resolveAssetRenditionUrl(asset, ['original', 'medium', 'thumbnail']),
    resolveAssetRenditionUrl(asset, ['medium', 'original', 'thumbnail']),
  ])
  const body: AssetLinksResponse = { downloadUrl, previewUrl, filename: asset.originalFilename ?? null }
  return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } })
}
