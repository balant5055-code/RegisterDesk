// What each certificate action does, as shown in its confirmation. PURE, client-safe. Every list answers the same
// questions: credits, what happens to the certificate, whether its link and QR still work, and who is told. The wording
// follows the code (./reissue, ./firestore revoke/restore, ./deletion): change the code there ⇒ check it here.

import type { CertificateHistoryAction, ReplacementKind } from './types'

const NOBODY_TOLD = 'Nobody is notified. Send the new certificate from Recipients when you are ready.'

export const replacementFacts = (kind: ReplacementKind, losesPhoto: boolean): string[] => [
  kind === 'correction'
    ? 'Free: no certificate credit is used, because this only corrects a certificate already issued.'
    : 'No certificate credit is used. The certificate type stays the same; another type has to be generated separately.',
  'A new certificate is made, with its own ID, verification link and QR code.',
  'The current certificate is marked “Replaced”. It stays in your history with its original file, but its link and QR code will show that it is no longer valid, and the participant can’t download it any more.',
  ...(losesPhoto ? ['The photo the participant added to the current certificate is not copied. They can add it again on the new one.'] : []),
  NOBODY_TOLD,
]

export const bulkReplacementFacts = (n: number): string[] => [
  `${n === 1 ? 'This certificate is' : `These ${n.toLocaleString('en-IN')} certificates are`} replaced by new ones in the current active design, or in the design of the program that matches.`,
  'No certificate credit is used. The certificate type stays the same.',
  'Each new certificate has its own ID, verification link and QR code. The old ones are marked “Replaced”: they stay in your history, but their links, QR codes and printed copies will show that they are no longer valid.',
  'Corrections made to a registration since then are printed too.',
  NOBODY_TOLD,
]

export const ORIGINAL_REGENERATION_FACTS: readonly string[] = [
  'The file is made again with the same saved details and the same design.',
  'The certificate ID, verification link and QR code stay the same and keep working.',
  'No certificate credit is used and nobody is notified.',
]

export const REVOKE_FACTS: readonly string[] = [
  'It can no longer be downloaded, and its verification link and QR code will show “Revoked”, with the reason you choose.',
  'The credit it used is not returned.',
  'The participant is not notified.',
  'You can restore it later.',
]

export const RESTORE_FACTS: readonly string[] = [
  'The original certificate becomes valid again: the same ID, file, verification link and QR code.',
  'No certificate credit is used and the participant is not notified.',
]

export const DELETE_CREDIT_FACT = 'Deleting an issued certificate does not return its credit.'

export const ACTIVATE_TEMPLATE_FACTS: readonly string[] = [
  'New certificates will use this design, except where a program names another template.',
  'Certificates already issued keep the design they were issued with. Their files, links and QR codes don’t change.',
  'A run already in progress finishes with the design it started with.',
  'Nothing is generated, no credit is used and nobody is notified.',
]

export const HISTORY_LABELS: Readonly<Record<CertificateHistoryAction, string>> = {
  issued: 'Issued', reissued: 'Reissued with corrected details', design_replaced: 'Replaced with another design',
  revoked: 'Revoked', restored: 'Restored', deleted: 'Deleted',
}
