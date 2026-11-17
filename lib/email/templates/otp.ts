// Premium OTP email template.
// White base, large monospace code display, Outlook + Gmail safe inline styles.

export interface OtpEmailParams {
  to:   string
  name: string    // first name or full name for salutation
  code: string    // N-digit code (plain text — only sent to the intended recipient)
  /**
   * Which audience the copy is written for. Omitted ⇒ 'organizer_verification', the
   * original wording, rendered byte-identically (organizer send-otp passes nothing).
   */
  variant?: OtpEmailVariant
  /**
   * The code's real lifetime, from the security policy that set its expiry. Omitted ⇒ the
   * original "10 minutes" text (byte-identical organizer output).
   */
  expiresInSeconds?: number
  /**
   * Attendee Auth Batch C — the link a code-free variant's button opens (the password-reset link). Rendered only for
   * a variant that defines `actionLabel`, and only when it is an http(s) URL.
   */
  actionUrl?: string
}

export type OtpEmailVariant =
  | 'organizer_verification'
  | 'attendee_signin'
  // Attendee Auth Batch B — explicit attendee account creation:
  | 'attendee_signup'            // the account-creation CODE
  | 'attendee_account_exists'    // NO code — an attendee account already exists for this email
  | 'attendee_use_email_code'    // NO code — this address already signs in to RegisterDesk (no new account)
  // Attendee Auth Batch C:
  | 'attendee_password_reset'    // NO code — a button linking to the attendee password-reset page

// ─── Helpers ──────────────────────────────────────────────────────────────────

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Split the code into digit-pairs for visual grouping: "628419" → "62 · 84 · 19".
// Every digit is kept for any configured length (security.otpDigits is 4..10); a
// six-digit code renders exactly as it always has.
function groupCode(code: string): string {
  const pairs: string[] = []
  for (let i = 0; i < code.length; i += 2) pairs.push(code.slice(i, i + 2))
  return pairs.join('&thinsp;·&thinsp;')
}

/** "10 minutes", "1 minute", "90 seconds" — never rounds a lifetime up. */
function formatLifetime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '10 minutes'
  const s = Math.floor(seconds)
  if (s % 60 === 0) {
    const m = s / 60
    return `${m} ${m === 1 ? 'minute' : 'minutes'}`
  }
  return `${s} ${s === 1 ? 'second' : 'seconds'}`
}

interface OtpCopy {
  subject:   string
  preheader: (code: string, lifetime: string) => string
  heading:   string
  intro:     (firstName: string) => string
  notice:    string
  /** Batch B — false for an informational notice that carries NO code (the code box and expiry are omitted). */
  showCode?: boolean
  /** Batch C — the button label for a variant that links to `actionUrl` (omitted ⇒ no button is ever rendered). */
  actionLabel?: string
}

const COPY: Record<OtpEmailVariant, OtpCopy> = {
  organizer_verification: {
    subject:   'Your RegisterDesk verification code',
    preheader: (code, lifetime) => `Verification code: ${code} — valid for ${lifetime}`,
    heading:   'Verify your email',
    intro:     firstName => `Hi ${firstName}, enter the code below inside RegisterDesk to verify
                    your email address and activate your account.`,
    notice:    `If you didn&apos;t create a RegisterDesk account, you can safely ignore
                    this email. No action is required.`,
  },
  attendee_signin: {
    subject:   'Your RegisterDesk sign-in code',
    preheader: (code, lifetime) => `Sign-in code: ${code} — valid for ${lifetime}`,
    heading:   'Your sign-in code',
    intro:     firstName => `Hi ${firstName}. Use this code to sign in and view your registrations, tickets and certificates.`,
    notice:    `If you didn&apos;t request this code, you can safely ignore this email.
                    No one can sign in without it.`,
  },
  // ── Attendee Auth Batch B ── generic wording: none of these says which kind of account an address holds.
  attendee_signup: {
    subject:   'Your RegisterDesk account code',
    preheader: (code, lifetime) => `Account code: ${code} — valid for ${lifetime}`,
    heading:   'Create your attendee account',
    intro:     firstName => `Hi ${firstName}. Use this code to finish creating your RegisterDesk attendee account. You will be asked to confirm before the account is created.`,
    notice:    `If you didn&apos;t ask to create an account, you can safely ignore this email.
                    No account is created without this code.`,
  },
  attendee_account_exists: {
    subject:   'You already have a RegisterDesk attendee account',
    preheader: () => 'Sign in with a one-time email code to see your registrations.',
    heading:   'You already have an account',
    intro:     firstName => `Hi ${firstName}. Someone asked to create a RegisterDesk attendee account for this email address, but one already exists. To see your registrations, tickets and certificates, sign in on the RegisterDesk attendee sign-in page with a one-time email code.`,
    notice:    `If this wasn&apos;t you, no action is needed — nothing has changed.`,
    showCode:  false,
  },
  attendee_use_email_code: {
    subject:   'About your RegisterDesk attendee access',
    preheader: () => 'Sign in with a one-time email code to see your registrations.',
    heading:   'Use an email code to see your registrations',
    intro:     firstName => `Hi ${firstName}. Someone asked to create a RegisterDesk attendee account for this email address. This address is already used to sign in to RegisterDesk, so a separate attendee account can&apos;t be created for it — and you don&apos;t need one. To see the registrations, tickets and certificates for this email, sign in on the RegisterDesk attendee sign-in page with a one-time email code.`,
    notice:    `If this wasn&apos;t you, no action is needed — nothing has changed.`,
    showCode:  false,
  },
  // ── Attendee Auth Batch C ── sent ONLY to an active attendee account (the request answers the same for everyone).
  attendee_password_reset: {
    subject:   'Reset your RegisterDesk attendee password',
    preheader: () => 'Use the link inside to choose a new password. It expires in 1 hour.',
    heading:   'Reset your password',
    intro:     firstName => `Hi ${firstName}. We received a request to reset the password for your RegisterDesk attendee account. Use the button below to choose a new password. The link works once and expires in 1 hour.`,
    notice:    `If you didn&apos;t ask for this, you can safely ignore this email — your password stays the same. You can always sign in with a one-time email code instead.`,
    showCode:  false,
    actionLabel: 'Choose a new password',
  },
}

/** Batch C — only an http(s) link is ever rendered as a button. */
function safeActionUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null
  } catch { return null }
}

function escAttr(s: string): string {
  return esc(s).replace(/"/g, '&quot;')
}

// ─── Template ─────────────────────────────────────────────────────────────────

export function otpTemplate(p: OtpEmailParams): { subject: string; html: string } {
  const copy      = COPY[p.variant ?? 'organizer_verification'] ?? COPY.organizer_verification
  const lifetime  = formatLifetime(p.expiresInSeconds)
  const firstName = esc(p.name.split(' ')[0] ?? p.name)
  const subject   = copy.subject
  const preheader = copy.preheader(p.code, lifetime)
  // Batch C — the action button (password-reset link). Empty for every other variant, so their output is unchanged.
  const actionHref   = copy.actionLabel ? safeActionUrl(p.actionUrl) : null
  const actionButton = actionHref ? `              <!-- ── Action button ── -->
              <tr>
                <td align="center" style="padding-bottom:32px;">
                  <a href="${escAttr(actionHref)}" target="_blank" rel="noopener"
                     style="display:inline-block;background:#4f46e5;color:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;
                            font-size:15px;font-weight:600;text-decoration:none;border-radius:10px;padding:14px 28px;">
                    ${esc(copy.actionLabel!)}
                  </a>
                  <p style="margin:14px 0 0;font-size:12px;color:#94a3b8;line-height:1.6;word-break:break-all;max-width:380px;" class="text-muted">
                    Or paste this link into your browser: ${esc(actionHref)}
                  </p>
                </td>
              </tr>
` : ''

  const html = `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<title>${esc(subject)}</title>
<style>
  @media (prefers-color-scheme: dark) {
    .email-bg   { background-color: #0f0f0f !important; }
    .email-card { background-color: #1a1a1a !important; border-color: #2d2d2d !important; }
    .email-footer { background-color: #111 !important; border-color: #2d2d2d !important; }
    .text-main  { color: #f0f0f0 !important; }
    .text-muted { color: #9ca3af !important; }
    .code-box   { background-color: #0d0d1a !important; border-color: #3730a3 !important; }
    .code-text  { color: #a5b4fc !important; }
  }
  @media only screen and (max-width: 600px) {
    .email-card { padding: 28px 20px !important; }
    .code-text  { font-size: 38px !important; letter-spacing: 0.14em !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#f1f5f9;" class="email-bg">

<!-- Preheader (hidden) -->
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;color:#f1f5f9;">
  ${esc(preheader)}
  &zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;
</div>

<!-- Outer wrapper -->
<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"
  style="background:#f1f5f9;padding:40px 16px;" class="email-bg">
  <tr>
    <td align="center">

      <!-- Container (max 600px) -->
      <table width="600" cellpadding="0" cellspacing="0" border="0" role="presentation"
        style="max-width:600px;width:100%;">

        <!-- ── Brand bar ── -->
        <tr>
          <td style="background:linear-gradient(135deg,#4f46e5 0%,#7c3aed 100%);
                     border-radius:16px 16px 0 0;padding:18px 32px;">
            <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation">
              <tr>
                <td>
                  <span style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;
                               font-size:13px;font-weight:700;color:#ffffff;letter-spacing:0.08em;">
                    REGISTERDESK
                  </span>
                </td>
                <td align="right">
                  <span style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;
                               font-size:11px;color:rgba(255,255,255,0.6);letter-spacing:0.04em;">
                    Email Verification
                  </span>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- ── Card body ── -->
        <tr>
          <td style="background:#ffffff;border:1px solid #e2e8f0;border-top:none;
                     border-radius:0;padding:40px 32px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;"
              class="email-card">

            <!-- Icon -->
            <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation">
              <tr>
                <td align="center" style="padding-bottom:24px;">
                  <div style="display:inline-block;background:#ede9fe;border-radius:50%;
                              width:64px;height:64px;line-height:64px;text-align:center;">
                    <span style="font-size:28px;line-height:64px;">✉️</span>
                  </div>
                </td>
              </tr>

              <!-- Heading -->
              <tr>
                <td align="center" style="padding-bottom:8px;">
                  <h1 style="margin:0;font-size:22px;font-weight:700;color:#0f172a;
                             letter-spacing:-0.02em;line-height:1.2;" class="text-main">
                    ${copy.heading}
                  </h1>
                </td>
              </tr>

              <!-- Subtext -->
              <tr>
                <td align="center" style="padding-bottom:32px;">
                  <p style="margin:0;font-size:14px;color:#64748b;line-height:1.6;
                            max-width:380px;" class="text-muted">
                    ${copy.intro(firstName)}
                  </p>
                </td>
              </tr>
${actionButton}
              ${copy.showCode === false ? '' : `<!-- ── OTP Code box ── -->
              <tr>
                <td align="center" style="padding-bottom:32px;">
                  <table cellpadding="0" cellspacing="0" border="0" role="presentation"
                    style="background:#f0f0ff;border:2px solid #c7d2fe;border-radius:12px;">
                    <tr>
                      <td style="padding:20px 36px;" class="code-box">
                        <div style="font-family:'Courier New',Courier,'Lucida Console',monospace;
                                    font-size:46px;font-weight:700;color:#312e81;
                                    letter-spacing:0.12em;line-height:1;text-align:center;
                                    white-space:nowrap;"
                             class="code-text">
                          ${groupCode(esc(p.code))}
                        </div>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>

              <!-- Expiry note -->
              <tr>
                <td align="center" style="padding-bottom:28px;">
                  <table cellpadding="0" cellspacing="0" border="0" role="presentation">
                    <tr>
                      <td style="background:#fef9c3;border:1px solid #fde047;border-radius:8px;
                                 padding:10px 20px;">
                        <p style="margin:0;font-size:12.5px;color:#854d0e;font-weight:500;
                                  text-align:center;">
                          ⏱ This code expires in <strong>${lifetime}</strong>
                        </p>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>`}

              <!-- Security notice -->
              <tr>
                <td align="center">
                  <p style="margin:0;font-size:12px;color:#94a3b8;line-height:1.6;
                            max-width:360px;" class="text-muted">
                    ${copy.notice}
                  </p>
                </td>
              </tr>

            </table>
          </td>
        </tr>

        <!-- ── Footer ── -->
        <tr>
          <td style="background:#f8fafc;border:1px solid #e2e8f0;border-top:none;
                     border-radius:0 0 16px 16px;padding:16px 32px;" class="email-footer">
            <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation">
              <tr>
                <td align="center">
                  <p style="margin:0;font-size:11.5px;color:#94a3b8;line-height:1.6;" class="text-muted">
                    Sent by&nbsp;<a href="https://registerdesk.in"
                      style="color:#6366f1;text-decoration:none;font-weight:500;">RegisterDesk</a>
                    &nbsp;·&nbsp;
                    <a href="https://registerdesk.in/privacy"
                      style="color:#94a3b8;text-decoration:underline;">Privacy Policy</a>
                  </p>
                </td>
              </tr>
            </table>
          </td>
        </tr>

      </table>
    </td>
  </tr>
</table>
</body>
</html>`

  return { subject, html }
}
