// Pure, dependency-free helpers for rendering outbound email templates.
// Extracted from worker.js so they can be unit tested with plain Node
// (`node --test`), without needing the Workers runtime or any bindings.
// `brand` is always the caller-supplied `emailTemplates.brand` object —
// these functions don't read email-templates.json themselves.

export function fillTemplate(str, vars) {
  return String(str || '').replace(/\{\{(\w+)\}\}/g, (_, key) => (vars[key] !== undefined ? String(vars[key]) : ''));
}

export function escapeHtmlForEmail(str) {
  return String(str || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

export function emailSignOff(signedBy, brand = {}) {
  const teamName = brand.signature || 'The Haolei Team';
  return signedBy ? `${signedBy}, ${teamName}` : teamName;
}

// Builds the optional structured pieces renderEmailHtml can layer on top of
// the plain-text body: a title/CTA straight from the template config, plus
// the role-change status card / OTP code box inferred from whichever vars
// this particular event happens to carry. The status card and code box are
// gated on `tpl.title` — admin heads-up copies share the same vars (they
// carry old_role/new_role too) but declare no title, so they stay plain
// one-line internal notes instead of picking up a stray status card.
export function buildEmailExtras(tpl, vars) {
  const extras = {};
  if (!tpl.title) return extras;

  extras.title = fillTemplate(tpl.title, vars);
  if (tpl.cta && tpl.cta.text && tpl.cta.url) {
    extras.cta = { text: fillTemplate(tpl.cta.text, vars), url: fillTemplate(tpl.cta.url, vars) };
  }
  if (vars.old_role && vars.new_role) extras.roleChange = { from: vars.old_role, to: vars.new_role };
  if (vars.otp) extras.otpCode = vars.otp;
  return extras;
}

// ── Design system ──────────────────────────────────────────────
// Deep forest green + warm gold, matching the public site's "Highland
// Earth" identity. Colors are a code-level design decision (not part of
// email-templates.json, which is for copy only).
const COLORS = {
  primary: '#234b38',
  accent: '#d9a441',
  bg: '#f8f8f6',
  card: '#ffffff',
  border: '#e7e4dc',
  text: '#1f2420',
  textSecondary: '#5c6b64',
  textMuted: '#8f9a94',
};
const FONT_STACK = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

function capitalizeRole(role) {
  const s = String(role || '');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function renderStatusCard({ from, to }) {
  const fromLabel = escapeHtmlForEmail(capitalizeRole(from));
  const toLabel = escapeHtmlForEmail(capitalizeRole(to));
  return `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;background:${COLORS.bg};border:1px solid ${COLORS.border};border-radius:12px;">
                <tr>
                  <td style="padding:22px 14px;text-align:center;width:41%;">
                    <div style="font-size:10.5px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:${COLORS.textMuted};margin-bottom:8px;">Previous Role</div>
                    <div style="font-size:17px;font-weight:700;color:${COLORS.textSecondary};">${fromLabel}</div>
                  </td>
                  <td style="width:18%;text-align:center;">
                    <div style="width:30px;height:30px;line-height:30px;border-radius:50%;background:${COLORS.accent};color:#ffffff;font-size:14px;font-weight:700;margin:0 auto;">&rarr;</div>
                  </td>
                  <td style="padding:22px 14px;text-align:center;width:41%;">
                    <div style="font-size:10.5px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:${COLORS.textMuted};margin-bottom:8px;">New Role</div>
                    <div style="font-size:17px;font-weight:700;color:${COLORS.primary};">${toLabel}</div>
                  </td>
                </tr>
              </table>`;
}

function renderOtpBox(code) {
  const safe = escapeHtmlForEmail(code);
  return `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;background:${COLORS.bg};border:1px solid ${COLORS.border};border-radius:12px;">
                <tr>
                  <td style="padding:22px;text-align:center;">
                    <div style="font-family:'SF Mono',Consolas,Menlo,monospace;font-size:28px;font-weight:800;letter-spacing:.3em;color:${COLORS.primary};">${safe}</div>
                  </td>
                </tr>
              </table>`;
}

// Single shared HTML shell for every outbound email — automated
// lifecycle/notification mail (sendTemplateEmail), the Feedback Inbox's
// manual admin replies (sendReplyEmail), and password resets all render
// through this, so a branding change only needs to happen in one place.
// Table-based layout + inline styles for compatibility with Outlook/older
// mail clients, not flexbox/grid.
//
// `bodyText` is plain text (already includes the sign-off) and is
// HTML-escaped here — callers must never pass pre-built HTML. `extras` adds
// optional structured pieces on top of the plain-text body:
//   title      — large heading shown right under the greeting
//   cta        — { text, url } primary button
//   roleChange — { from, to } renders the Previous/New Role status card
//   otpCode    — renders a large styled verification-code box
export function renderEmailHtml(bodyText, brand = {}, extras = {}) {
  const shortName = brand.short_name || 'Haolei';
  const tagline = brand.tagline || '';
  const publicUrl = brand.public_url || 'https://dic.example.invalid';
  const displayUrl = publicUrl.replace(/^https?:\/\//, '');
  const year = new Date().getUTCFullYear();

  // The last block is always the "— <signOff>" line appended by
  // emailSignOff() — pull it out and render it as a proper signature
  // (avatar initial + name) instead of a plain paragraph.
  const blocks = escapeHtmlForEmail(bodyText).split(/\n{2,}/);
  let signatureHtml = '';
  if (blocks.length && /^—\s/.test(blocks[blocks.length - 1])) {
    const signOffLine = blocks.pop().replace(/^—\s*/, '');
    const commaIdx = signOffLine.indexOf(', ');
    const person = commaIdx === -1 ? '' : signOffLine.slice(0, commaIdx);
    const team = commaIdx === -1 ? signOffLine : signOffLine.slice(commaIdx + 2);
    const initial = (person || shortName || team).trim().charAt(0).toUpperCase();
    signatureHtml = `
              <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:4px;">
                <tr>
                  <td style="border-left:3px solid ${COLORS.accent};padding-left:16px;">
                    <table role="presentation" cellpadding="0" cellspacing="0">
                      <tr>
                        <td style="padding-right:14px;vertical-align:middle;">
                          <div style="width:36px;height:36px;border-radius:50%;background:${COLORS.primary};color:#ffffff;box-shadow:0 0 0 2px rgba(217,164,65,0.4);font-family:Georgia,'Times New Roman',serif;font-weight:700;font-size:15px;line-height:36px;text-align:center;">${initial}</div>
                        </td>
                        <td style="vertical-align:middle;">
                          ${person ? `<div style="font-size:14px;font-weight:700;color:${COLORS.text};">${person}</div>` : ''}
                          <div style="font-size:13px;${person ? `color:${COLORS.textSecondary};` : `font-weight:700;color:${COLORS.text};`}">${team}</div>
                          <div style="font-size:11.5px;color:${COLORS.textMuted};margin-top:2px;">${escapeHtmlForEmail(shortName)}${tagline ? ` &middot; ${escapeHtmlForEmail(tagline)}` : ''}</div>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>`;
  }

  // First remaining block is the personal greeting ("Hi {{name}},") — kept
  // visually distinct (full-strength text color) from the supporting copy.
  const greeting = blocks.shift() || '';
  const greetingHtml = greeting
    ? `<p style="margin:0 0 20px;font-size:15.5px;color:${COLORS.text};">${greeting}</p>`
    : '';

  const isNotification = !!extras.title;
  const titleHtml = extras.title
    ? `<h1 style="margin:0 0 14px;font-size:25px;line-height:1.32;font-weight:800;color:${COLORS.text};letter-spacing:-0.01em;">${escapeHtmlForEmail(extras.title)}</h1>`
    : '';

  let insertHtml = '';
  if (extras.roleChange) insertHtml = renderStatusCard(extras.roleChange);
  else if (extras.otpCode) insertHtml = renderOtpBox(extras.otpCode);

  // Supporting paragraphs read as soft secondary text once there's a bold
  // title above them; plain conversational replies (no title) stay full-strength.
  const paragraphColor = isNotification ? COLORS.textSecondary : COLORS.text;
  // When there's a CTA button, the plain-text body may still spell the raw
  // URL out (for plain-text-only clients) — don't show that same URL again
  // as its own paragraph once the button already covers it.
  const ctaUrlEscaped = extras.cta && extras.cta.url ? escapeHtmlForEmail(extras.cta.url) : null;
  const visibleBlocks = ctaUrlEscaped ? blocks.filter(block => !block.includes(ctaUrlEscaped)) : blocks;

  const contentHtml = visibleBlocks
    .map((block, i) => {
      const p = `<p style="margin:0 0 16px;white-space:pre-line;color:${paragraphColor};font-size:15px;line-height:1.65;">${block}</p>`;
      return i === 0 && insertHtml ? p + insertHtml : p;
    })
    .join('');

  const ctaHtml = extras.cta && extras.cta.text && extras.cta.url
    ? `
              <table role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 6px;">
                <tr>
                  <td style="border-radius:10px;background:${COLORS.primary};">
                    <a href="${escapeHtmlForEmail(extras.cta.url)}" style="display:inline-block;padding:14px 32px;font-size:14.5px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;">${escapeHtmlForEmail(extras.cta.text)}</a>
                  </td>
                </tr>
              </table>
              <div style="font-size:11.5px;color:${COLORS.textMuted};margin:14px 0 4px;line-height:1.6;">
                Having trouble with the button? Copy and paste this link into your browser:<br>
                <a href="${escapeHtmlForEmail(extras.cta.url)}" style="color:${COLORS.textSecondary};word-break:break-all;">${escapeHtmlForEmail(extras.cta.url)}</a>
              </div>`
    : '';

  return `<!DOCTYPE html>
<html>
  <head><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
  <body style="margin:0;padding:0;background:${COLORS.bg};font-family:${FONT_STACK};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.bg};padding:40px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${COLORS.card};border-radius:16px;overflow:hidden;border:1px solid ${COLORS.border};box-shadow:0 4px 20px rgba(35,75,56,0.08);">
            <tr>
              <td style="background:${COLORS.primary};padding:36px 40px 28px;">
                <div style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.01em;">${escapeHtmlForEmail(shortName)}</div>
                ${tagline ? `<div style="font-size:13px;color:rgba(255,255,255,.72);margin-top:4px;">${escapeHtmlForEmail(tagline)}</div>` : ''}
              </td>
            </tr>
            <tr>
              <td style="height:3px;background:${COLORS.accent};line-height:0;font-size:0;">&nbsp;</td>
            </tr>
            <tr>
              <td style="padding:40px 40px 8px;">
                ${greetingHtml}
                ${titleHtml}
                ${contentHtml}
                ${ctaHtml}
              </td>
            </tr>
            ${signatureHtml ? `<tr><td style="padding:8px 40px 28px;">${signatureHtml}</td></tr>` : ''}
            <tr>
              <td style="padding:8px 40px 36px;">
                <div style="border-top:1px solid ${COLORS.border};margin:8px 0 20px;"></div>
                <div style="font-size:12.5px;color:${COLORS.textMuted};line-height:1.7;">
                  <a href="${escapeHtmlForEmail(publicUrl)}" style="color:${COLORS.primary};text-decoration:none;font-weight:700;">${escapeHtmlForEmail(displayUrl)}</a>
                  <div style="margin-top:2px;">Powered by Mara Language Preservation (MLP)</div>
                </div>
              </td>
            </tr>
          </table>
          <div style="max-width:600px;margin:20px auto 0;font-size:11.5px;color:${COLORS.textMuted};text-align:center;line-height:1.7;">
            You are receiving this email because of activity related to your account or a submission on ${escapeHtmlForEmail(shortName)}.<br>
            &copy; ${year} Mara Language Preservation (MLP)
          </div>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}
