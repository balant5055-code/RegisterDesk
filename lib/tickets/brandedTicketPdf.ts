// The organizer-branded ticket as an A4 PDF, made in memory — SERVER ONLY.
//
// The picture is the same one the WhatsApp ticket uses (./brandedTicketImage). Under it, as real text, are the two
// references support needs and the entry instruction. Used for a VALID ticket only; every other ticket, and every ticket
// whose branding is off or unavailable, is drawn by ./pdf.

import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import { BRANDED_TICKET_HEIGHT, BRANDED_TICKET_WIDTH } from './brandedTicketImage'

const W = 595, H = 842                                       // A4 portrait, as ./pdf
const IMAGE_W = 540, IMAGE_H = (IMAGE_W * BRANDED_TICKET_HEIGHT) / BRANDED_TICKET_WIDTH
const INK = rgb(0.12, 0.06, 0.2), MUTED = rgb(0.36, 0.32, 0.44)

// The standard fonts cover WinAnsi only and throw on anything else. These lines are ids and dates, so nothing is lost.
const latin = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '').trim()

export async function brandedTicketPdf(t: { png: Uint8Array; registrationId: string; registeredOn?: string }): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.setTitle('Event ticket')
  const [regular, bold, image] = await Promise.all([doc.embedFont(StandardFonts.Helvetica), doc.embedFont(StandardFonts.HelveticaBold), doc.embedPng(t.png)])
  const page = doc.addPage([W, H])
  const top  = H - 28
  page.drawImage(image, { x: (W - IMAGE_W) / 2, y: top - IMAGE_H, width: IMAGE_W, height: IMAGE_H })

  const centred = (text: string, y: number, font: PDFFont, size: number, color = INK) => {
    let line = latin(text), at = size
    while (at > 6 && font.widthOfTextAtSize(line, at) > IMAGE_W) at -= 0.5
    while (line && font.widthOfTextAtSize(line, at) > IMAGE_W) line = line.slice(0, -1)
    if (line) page.drawText(line, { x: (W - font.widthOfTextAtSize(line, at)) / 2, y, size: at, font, color })
  }
  centred('Show this QR code at the event entrance for check-in.', top - IMAGE_H - 34, bold, 11.5)
  centred([`Registration ID: ${t.registrationId}`, t.registeredOn ? `Registered on ${t.registeredOn}` : ''].filter(Boolean).join('   |   '), top - IMAGE_H - 54, regular, 9, MUTED)
  return doc.save()
}
