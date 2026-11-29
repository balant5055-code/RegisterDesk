# JPEG structure fixtures (Task 1.1 P1)

`browser/` holds **real browser encoder output**: `canvas.toBlob('image/jpeg', q)` run in each
browser on synthetic drawn content (gradients and shapes, with no photos and no personal data).
`browser/manifest.json` records the browser versions and what was observed.

Regenerate them with `node tests/fixtures/jpeg/generate-browser-fixtures.mjs <repoRoot>`. It needs
nothing installed:

- Chrome and Edge run through the existing Playwright (`channel: 'chrome' | 'msedge'`).
- Firefox runs through WebDriver BiDi over Node's built-in WebSocket, with a temporary profile that
  is deleted afterwards.

| Browser | Version | Output | ICC (APP2) | EXIF / XMP / IPTC / COM | `display-p3` canvas |
|---|---|---|---|---|---|
| Chrome | 157.0.8103.52 | baseline, 3 components, JFIF | **one APP2 ICC chunk on every file, even sRGB** | none | supported, embeds a P3 profile |
| Edge | 157.0.4341.60 | byte-identical to Chrome (same Blink encoder; not independent evidence) | same as Chrome | none | same as Chrome |
| Firefox | 156.0.1 | baseline, 3 components, JFIF | **none** | none | not supported (context stays `srgb`) |
| Safari | **not available** | no fixture exists; this host is Windows with no WebKit build | | | |

Orientation: the test source is a browser-drawn JPEG carrying an injected EXIF Orientation = 6. In all
three browsers, `createImageBitmap(..., { imageOrientation: 'from-image' })` decoded the 300×200 source
as 200×300, and the re-encoded output carries no EXIF.

Progressive JPEG: no browser canvas encoder produces one. The progressive (SOF2) cases in
`tests/unit/jpegStructure.test.ts` use **synthetic** marker structures that are labelled as synthetic there.

Do not add a Safari fixture unless it was produced by a real Safari.
