'use client'

// The organizer's logo on a public event page, or — when there is none, or it does not load — the template's own
// fallback (its initial-letter avatar). Markup and classes belong to each template: this only decides which one shows.

import { useCallback, useState, type ReactNode } from 'react'

export function OrganizerLogo({ src, alt, className, frameClassName, loading, fallback = null }: {
  src:             string | null | undefined
  alt:             string
  className:       string
  /** Wraps the image only (never the fallback), for templates whose frame belongs to the logo. */
  frameClassName?: string
  loading?:        'lazy'
  fallback?:       ReactNode
}) {
  const url = src?.trim() ?? ''
  const [failed, setFailed] = useState('')                     // the link that failed, so a new link gets its own try
  // An image can fail BEFORE React attaches onError (server-rendered HTML); read the DOM.
  const settle = useCallback((node: HTMLImageElement | null) => {
    if (node && node.complete && node.naturalWidth === 0 && node.getAttribute('src')) setFailed(url)
  }, [url])
  if (!url || failed === url) return <>{fallback}</>
  // eslint-disable-next-line @next/next/no-img-element -- organizer-supplied logo URL of any host
  const image = <img ref={settle} src={url} alt={alt} className={className} loading={loading} decoding={loading ? 'async' : undefined} onError={() => setFailed(url)} />
  return frameClassName ? <div className={frameClassName}>{image}</div> : image
}
