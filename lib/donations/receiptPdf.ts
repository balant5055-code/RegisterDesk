// Server-only: PDF receipt generator using pdf-lib with WinAnsi-safe fonts.
//
// WinAnsi constraint: pdf-lib's StandardFonts (Helvetica, HelveticaBold) only
// encode U+0020–U+007E and U+00A0–U+00FF.  This means:
//   • ₹ (U+20B9, RUPEE SIGN) cannot be used — amounts use "INR" prefix instead.
//   • All user-supplied strings (names, titles) must pass through sanitizePdf().

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'

// ─── Colours ──────────────────────────────────────────────────────────────────

const C_ORANGE    = rgb(249 / 255,  115 / 255,  22 / 255)   // orange-500 #f97316
const C_WHITE     = rgb(1, 1, 1)
const C_BLACK     = rgb(0, 0, 0)
const C_GREY      = rgb(0.42, 0.42, 0.42)
const C_LIGHTGREY = rgb(0.92, 0.92, 0.93)
const C_EMERALD   = rgb(4  / 255, 120 / 255, 87 / 255)      // #047857

// ─── WinAnsi sanitiser ────────────────────────────────────────────────────────

// M2-11 — accepts ANY value: a stored receipt can lack a field the type promises, and `undefined.replace` took the whole
// PDF down. A non-string prints nothing (its row is omitted), never "undefined".
function sanitizePdf(str: unknown): string {
  return typeof str === 'string' ? str.replace(/[^\x20-\x7E\xA0-\xFF]/g, '').trim() : ''
}

// ─── Formatters ───────────────────────────────────────────────────────────────

export function fmtReceiptDate(d: Date): string {
  // M2-11 — an invalid date prints nothing rather than "Invalid Date"
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-IN', {
    day: 'numeric', month: 'long', year: 'numeric',
  })
}

function fmtINR(rupees: number): string {
  try {
    return 'INR ' + new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(rupees)
  } catch {
    return `INR ${rupees.toLocaleString()}`
  }
}

function fmtExpiryDate(dateStr: string): string {
  if (!dateStr) return ''
  const [y, m, d] = dateStr.split('-').map(Number)
  if (!y || !m || !d) return dateStr
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'long', year: 'numeric',
  })
}

// ─── Layout (M2-11) ───────────────────────────────────────────────────────────
//
// M2-8 found every section heading drawn 2–3 pt above its first field label — DONOR over NAME, RECEIPT over RECEIPT
// NUMBER, CAMPAIGN over CAMPAIGN NAME, PAYMENT over AMOUNT DONATED, the 80G heading over its labels — and the 28 pt
// amount reaching up into both. The cause: fixed offsets (heading at y+10, the cursor then moved only 6 pt, and the label
// was drawn at y+13) that were never measured against each other. Values were also cut at a fixed 30 / 70 CHARACTERS
// with no marker, so a long email or campaign name was silently shortened on a financial record.
//
// Now one cursor, `top` = the top edge of the next element, and every element advances it by its MEASURED height
// (Helvetica cap height 0.718 em, descender 0.207 em). Values wrap to their column's real width (max 3 lines; a cut ends
// in "..."). Sizes, colours, order and wording are unchanged.

type Fonts = { regular: PDFFont; bold: PDFFont }
const CAP = 0.718, DESC = 0.207
const SEC_SIZE = 7.5, LABEL_SIZE = 7, VALUE_SIZE = 11, VALUE_LEADING = 14
const SEC_GAP   = 7    // heading → first label
const LABEL_GAP = 5    // label → value
const FIELD_GAP = 13   // value → next label
const MAX_LINES = 3

/** Greedy word wrap measured in the real font; hard-splits an unbreakable token (an email); marks a cut with "...". */
function wrapText(text: unknown, font: PDFFont, size: number, maxWidth: number, maxLines: number): string[] {
  const clean = sanitizePdf(text)
  if (!clean) return []
  const lines: string[] = []
  let line = ''
  for (const word of clean.split(/\s+/)) {
    const candidate = line ? `${line} ${word}` : word
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) { line = candidate; continue }
    if (line) lines.push(line)
    if (font.widthOfTextAtSize(word, size) > maxWidth) {
      let chunk = ''
      for (const ch of word) {
        if (font.widthOfTextAtSize(chunk + ch, size) > maxWidth) { lines.push(chunk); chunk = ch } else chunk += ch
      }
      line = chunk
    } else {
      line = word
    }
    if (lines.length >= maxLines) break
  }
  if (line && lines.length < maxLines) lines.push(line)
  const shown = lines.slice(0, maxLines)
  if (shown.join('').replace(/\s/g, '').length < clean.replace(/\s/g, '').length) {
    let last = shown[shown.length - 1]
    while (last && font.widthOfTextAtSize(`${last}...`, size) > maxWidth) last = last.slice(0, -1)
    shown[shown.length - 1] = `${last}...`
  }
  return shown
}

/** A section heading (wraps to two lines if it must). Returns the `top` for the first label below it. */
function drawSectionLabel(page: PDFPage, fonts: Fonts, text: string, x: number, top: number, width: number,
  color = C_GREY): number {
  const lines = wrapText(text.toUpperCase(), fonts.regular, SEC_SIZE, width, 2)
  let baseline = top - CAP * SEC_SIZE
  for (const [i, l] of lines.entries()) {
    baseline = top - CAP * SEC_SIZE - i * (SEC_SIZE + 3)
    page.drawText(l, { x, y: baseline, size: SEC_SIZE, font: fonts.regular, color })
  }
  return baseline - DESC * SEC_SIZE - SEC_GAP
}

function drawSeparator(page: PDFPage, x1: number, x2: number, y: number): void {
  page.drawLine({
    start:     { x: x1, y },
    end:       { x: x2, y },
    thickness: 0.5,
    color:     C_LIGHTGREY,
  })
}

/** A labelled field whose value wraps to `width`. Returns the next `top`; an empty value draws nothing at all. */
function drawField(page: PDFPage, fonts: Fonts, label: string, value: unknown, x: number, top: number, width: number,
  valueColor = C_BLACK): number {
  const lines = wrapText(value, fonts.bold, VALUE_SIZE, width, MAX_LINES)
  if (lines.length === 0) return top
  const labelBase = top - CAP * LABEL_SIZE
  page.drawText(label.toUpperCase(), { x, y: labelBase, size: LABEL_SIZE, font: fonts.regular, color: C_GREY })
  const first = labelBase - DESC * LABEL_SIZE - LABEL_GAP - CAP * VALUE_SIZE
  for (const [i, l] of lines.entries()) {
    page.drawText(l, { x, y: first - i * VALUE_LEADING, size: VALUE_SIZE, font: fonts.bold, color: valueColor })
  }
  return first - (lines.length - 1) * VALUE_LEADING - DESC * VALUE_SIZE - FIELD_GAP
}

/** Two fields side by side; the cursor moves below the TALLER one. */
function drawFieldPair(page: PDFPage, fonts: Fonts,
  left: { label: string; value: unknown }, right: { label: string; value: unknown },
  xL: number, xR: number, top: number, widthL: number, widthR: number): number {
  const a = drawField(page, fonts, left.label, left.value, xL, top, widthL)
  const b = drawField(page, fonts, right.label, right.value, xR, top, widthR)
  return Math.min(a, b)
}

// ─── Public interface ─────────────────────────────────────────────────────────

export interface ReceiptPdfParams {
  receiptNumber:  string
  donorName:      string
  donorEmail:     string
  campaignTitle:  string
  organizerName:  string
  amountRupees:   number
  transactionId:  string    // razorpayPaymentId
  paidAt:         Date
  is80G:          boolean
  // 80G fields — only used when is80G === true
  organizerPan?:        string
  reg80GNumber?:        string
  reg80GCertExpiry?:    string   // YYYY-MM-DD
}

export async function generateReceiptPdf(params: ReceiptPdfParams): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create()
  const fontR  = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const fontB  = await pdfDoc.embedFont(StandardFonts.HelveticaBold)
  const fonts  = { regular: fontR, bold: fontB }

  // A4 portrait
  const W = 595
  const H = 842
  const page = pdfDoc.addPage([W, H])

  const MARGIN = 44
  const xL = MARGIN          // left column x
  const xR = MARGIN + 260    // right column x

  // ── Header band ─────────────────────────────────────────────────────────────

  const HEADER_H = 88
  page.drawRectangle({ x: 0, y: H - HEADER_H, width: W, height: HEADER_H, color: C_ORANGE })

  page.drawText('REGISTERDESK', {
    x: MARGIN, y: H - 22,
    size: 9, font: fontR,
    color: C_WHITE,
    opacity: 0.85,
  })

  page.drawText('Donation Receipt', {
    x: MARGIN, y: H - 50,
    size: 22, font: fontB,
    color: C_WHITE,
  })

  // Receipt number in header (right-aligned)
  const rnLabel = sanitizePdf(params.receiptNumber)
  const rnWidth = fontB.widthOfTextAtSize(rnLabel, 10)
  page.drawText(rnLabel, {
    x: W - MARGIN - rnWidth, y: H - 38,
    size: 10, font: fontB,
    color: C_WHITE,
  })
  const dateLabel = fmtReceiptDate(params.paidAt)
  const dLWidth   = fontR.widthOfTextAtSize(dateLabel, 8)
  if (dateLabel) {
    page.drawText(dateLabel, {
      x: W - MARGIN - dLWidth, y: H - 54,
      size: 8, font: fontR,
      color: C_WHITE,
      opacity: 0.85,
    })
  }

  // ── Content ──────────────────────────────────────────────────────────────────

  const colL = xR - xL - 16            // left column width (a gutter before the right column)
  const colR = W - MARGIN - xR         // right column width
  const full = W - MARGIN * 2
  let top = H - HEADER_H - 26          // top edge of the next element, below the header band

  // ── Donor + Receipt info (two columns) ────────────────────────────────────

  top = Math.min(
    drawSectionLabel(page, fonts, 'Donor', xL, top, colL),
    drawSectionLabel(page, fonts, 'Receipt', xR, top, colR),
  )
  top = drawFieldPair(page, fonts,
    { label: 'Name',           value: params.donorName   },
    { label: 'Receipt Number', value: params.receiptNumber },
    xL, xR, top, colL, colR,
  )
  top = drawFieldPair(page, fonts,
    { label: 'Email', value: params.donorEmail },
    { label: 'Date',  value: fmtReceiptDate(params.paidAt) },
    xL, xR, top, colL, colR,
  )

  drawSeparator(page, MARGIN, W - MARGIN, top + 4)
  top -= 14

  // ── Campaign info ─────────────────────────────────────────────────────────

  top = drawSectionLabel(page, fonts, 'Campaign', xL, top, full)
  top = drawField(page, fonts, 'Campaign Name', params.campaignTitle, xL, top, full)
  top = drawField(page, fonts, 'Organization',  params.organizerName, xL, top, full)

  drawSeparator(page, MARGIN, W - MARGIN, top + 4)
  top -= 14

  // ── Payment info ──────────────────────────────────────────────────────────

  top = drawSectionLabel(page, fonts, 'Payment', xL, top, full)

  // Large amount display — measured: its label, then the amount's cap height below it. A missing / non-finite amount
  // is never printed as "INR NaN": it says so, smaller and in grey.
  const amountOk = typeof params.amountRupees === 'number' && Number.isFinite(params.amountRupees)
  const amtText  = amountOk ? fmtINR(params.amountRupees) : 'Amount unavailable'
  const amtSize  = amountOk ? 28 : 16
  const amtLabelBase = top - CAP * SEC_SIZE
  page.drawText('AMOUNT DONATED', { x: xL, y: amtLabelBase, size: SEC_SIZE, font: fontR, color: C_GREY })
  const amtBase = amtLabelBase - DESC * SEC_SIZE - LABEL_GAP - CAP * amtSize
  page.drawText(amtText, { x: xL, y: amtBase, size: amtSize, font: fontB, color: amountOk ? C_ORANGE : C_GREY })
  top = amtBase - DESC * amtSize - FIELD_GAP

  top = drawFieldPair(page, fonts,
    { label: 'Transaction ID',  value: params.transactionId },
    { label: 'Payment Method',  value: 'Online (Razorpay)'  },
    xL, xR, top, colL, colR,
  )

  // ── 80G Section ───────────────────────────────────────────────────────────

  if (params.is80G) {
    drawSeparator(page, MARGIN, W - MARGIN, top + 4)
    top -= 14

    // Section heading in emerald (wraps rather than running under the labels)
    top = drawSectionLabel(page, fonts,
      '80G Tax Benefit - This donation qualifies for Income Tax deduction under Section 80G', xL, top, full, C_EMERALD)

    top = drawFieldPair(page, fonts,
      { label: 'NGO / Org PAN',         value: params.organizerPan      ?? '' },
      { label: '80G Registration No.',   value: params.reg80GNumber      ?? '' },
      xL, xR, top, colL, colR,
    )

    if (params.reg80GCertExpiry) {
      top = drawField(page, fonts, '80G Certificate Valid Until',
        fmtExpiryDate(params.reg80GCertExpiry), xL, top, full)
    }

    // Legal note — wrapped and measured like everything else
    const noteText =
      'Please retain this receipt. The tax deduction amount may vary ' +
      'based on the applicable 80G rate. Consult your tax advisor.'
    for (const [i, l] of wrapText(noteText, fontR, 8, full, 3).entries()) {
      page.drawText(l, { x: MARGIN, y: top - CAP * 8 - i * 10, size: 8, font: fontR, color: C_GREY })
    }
  }

  // ── Footer ────────────────────────────────────────────────────────────────

  page.drawRectangle({ x: 0, y: 0, width: W, height: 32, color: C_LIGHTGREY })
  page.drawText(
    'This is a computer-generated receipt and does not require a signature.  ' +
    'Powered by RegisterDesk · registerdesk.in',
    { x: MARGIN, y: 10, size: 7, font: fontR, color: C_GREY, maxWidth: W - MARGIN * 2 },
  )

  return pdfDoc.save()
}
