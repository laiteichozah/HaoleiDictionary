import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillTemplate, emailSignOff, renderEmailHtml, buildEmailExtras } from './email-render.mjs';
import emailTemplates from './email-templates.json' with { type: 'json' };

const brand = emailTemplates.brand;

test('fillTemplate substitutes known placeholders and blanks out unknown ones', () => {
  assert.equal(fillTemplate('Hi {{name}}, code is {{otp}}', { name: 'Sarah', otp: '123456' }), 'Hi Sarah, code is 123456');
  assert.equal(fillTemplate('Hi {{name}}', {}), 'Hi ');
});

test('emailSignOff signs as the team by default, and attributes a person when given', () => {
  assert.equal(emailSignOff(undefined, brand), 'The Haolei Team');
  assert.equal(emailSignOff('Lianmawi', brand), 'Lianmawi, The Haolei Team');
});

// Regression guard: role change / ban / delete / approval must not name the
// acting admin to the affected user — only the heads-up copy to other admins
// should. See the "hide who did it" change.
test('user-facing templates never expose {{performed_by}}, admin copies still do', () => {
  for (const key of ['approved', 'role_modified', 'banned', 'deleted']) {
    const userTpl = emailTemplates[key].user;
    assert.doesNotMatch(userTpl.subject + userTpl.body, /\{\{performed_by\}\}/,
      `${key}.user should not mention performed_by`);

    const adminTpl = emailTemplates[key].admin;
    assert.match(adminTpl.subject + adminTpl.body, /\{\{performed_by\}\}/,
      `${key}.admin should still mention performed_by`);
  }
});

test('deleted templates (user and admin) carry the deletion reason', () => {
  assert.match(emailTemplates.deleted.user.body, /\{\{reason\}\}/);
  assert.match(emailTemplates.deleted.admin.body, /\{\{reason\}\}/);
});

test('renderEmailHtml escapes HTML in the body instead of injecting it raw', () => {
  const html = renderEmailHtml('Hi <script>alert(1)</script>', brand);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;/);
});

test('renderEmailHtml renders the sign-off as a styled signature block, not a plain paragraph', () => {
  const text = `Your account was updated.\n\n— ${emailSignOff(undefined, brand)}`;
  const html = renderEmailHtml(text, brand);
  // The sign-off line must not appear as its own <p> like a normal body paragraph.
  assert.doesNotMatch(html, /<p[^>]*>The Haolei Team<\/p>/);
  // It must appear inside the styled signature block instead (gold accent bar).
  assert.match(html, /border-left:3px solid #d9a441/);
  assert.match(html, /The Haolei Team/);
});

test('renderEmailHtml attributes a manual reply to the signing admin, not just the team', () => {
  const text = `Thanks for the report.\n\n— ${emailSignOff('Lianmawi', brand)}`;
  const html = renderEmailHtml(text, brand);
  assert.match(html, />Lianmawi</);
  assert.match(html, />The Haolei Team</);
});

test('renderEmailHtml falls back to sane defaults when brand is missing', () => {
  const html = renderEmailHtml('Hi there.', {});
  assert.match(html, />Haolei</);
  assert.match(html, /dic\.example\.invalid/);
});

test('renderEmailHtml renders an extras.title as a heading, and omits it when absent', () => {
  const withTitle = renderEmailHtml('Hi Sarah,\n\nSomething happened.', brand, { title: 'Your role has been updated' });
  assert.match(withTitle, /<h1[^>]*>Your role has been updated<\/h1>/);

  const withoutTitle = renderEmailHtml('Hi Sarah,\n\nSomething happened.', brand);
  assert.doesNotMatch(withoutTitle, /<h1/);
});

test('renderEmailHtml renders extras.roleChange as a Previous/New Role status card', () => {
  const html = renderEmailHtml('Hi Sarah,\n\nYour role changed.', brand, {
    title: 'Your role has been updated',
    roleChange: { from: 'translator', to: 'reviewer' },
  });
  assert.match(html, />Previous Role</);
  assert.match(html, />New Role</);
  assert.match(html, />Translator</);
  assert.match(html, />Reviewer</);
});

test('renderEmailHtml renders extras.otpCode as a styled code box, not inline text', () => {
  const html = renderEmailHtml('Hi Sarah,\n\nHere is your code.', brand, { otpCode: 'K7MPQ45' });
  assert.match(html, /letter-spacing:\.3em[^>]*>K7MPQ45</);
});

test('renderEmailHtml renders extras.cta as a button linking to the given url', () => {
  const html = renderEmailHtml('Hi Sarah,\n\nAll set.', brand, { cta: { text: 'Open Dictionary', url: 'https://dic.example.invalid' } });
  assert.match(html, /<a href="https:\/\/dic\.example\.invalid"[^>]*>Open Dictionary<\/a>/);
});

test('renderEmailHtml omits the CTA button when cta is missing text or url', () => {
  const html = renderEmailHtml('Hi Sarah,\n\nNo action needed.', brand, { cta: { text: 'Click me' } });
  assert.doesNotMatch(html, /Click me/);
});

test('renderEmailHtml does not repeat the CTA url as its own paragraph once the button covers it', () => {
  const url = 'https://admindic.example.invalid/?set-password=abc123';
  const text = `Hi Sarah,\n\nReset your password.\n\nOpen Dashboard: ${url}`;
  const html = renderEmailHtml(text, brand, { title: 'Reset your password', cta: { text: 'Open Dashboard', url } });
  // The plain-text fallback line ("Open Dashboard: <url>") must not also render as its
  // own visible paragraph — only inside the button and the "trouble with the button?" note.
  assert.doesNotMatch(html, /<p[^>]*>Open Dashboard: /);
  assert.match(html, /Having trouble with the button/);
});

// Regression guard: templates that declare a cta must carry both text and a
// {{...}} url placeholder, or buildEmailExtras in worker.js will silently drop it.
test('every declared template cta has both text and a url template', () => {
  for (const key of Object.keys(emailTemplates)) {
    if (key === 'brand' || key === '_readme') continue;
    const cta = emailTemplates[key].user && emailTemplates[key].user.cta;
    if (!cta) continue;
    assert.ok(cta.text, `${key}.user.cta needs text`);
    assert.match(cta.url, /\{\{\w+\}\}/, `${key}.user.cta.url should be a {{placeholder}}`);
  }
});

// buildEmailExtras is what actually decides — for each real, live template —
// whether an email gets a title, a CTA, a role-change status card, or an OTP
// box. These exercise it against the real email-templates.json, not hand-rolled
// fixtures, so a copy edit that breaks the wiring fails here.
test('buildEmailExtras infers the role-change status card from old_role/new_role vars', () => {
  const vars = { ...brand, name: 'Sarah', old_role: 'translator', new_role: 'reviewer' };
  const extras = buildEmailExtras(emailTemplates.role_modified.user, vars);
  assert.equal(extras.title, 'Your role has been updated');
  assert.deepEqual(extras.roleChange, { from: 'translator', to: 'reviewer' });
  assert.equal(extras.cta.text, 'Open Dictionary');
  assert.equal(extras.cta.url, brand.public_url);
  assert.equal(extras.otpCode, undefined);
});

test('buildEmailExtras infers the OTP code box from the otp var', () => {
  const vars = { ...brand, name: 'Sarah', otp: 'K7MPQ45', expires_in: '10 minutes' };
  const extras = buildEmailExtras(emailTemplates.otp_verification.user, vars);
  assert.equal(extras.otpCode, 'K7MPQ45');
  assert.equal(extras.roleChange, undefined);
  assert.equal(extras.cta, undefined); // otp_verification has no CTA
});

test('buildEmailExtras fills the CTA url placeholder rather than leaving it literal', () => {
  const vars = { ...brand, name: 'Sarah', role: 'Editor' };
  const extras = buildEmailExtras(emailTemplates.approved.user, vars);
  assert.equal(extras.cta.text, 'Open Dashboard');
  assert.equal(extras.cta.url, brand.dashboard_url);
  assert.doesNotMatch(extras.cta.url, /\{\{/);
});

test('buildEmailExtras produces no title/cta/card for admin heads-up copies', () => {
  // Admin copies share the same vars as the user email (old_role/new_role,
  // performed_by) but declare no title in the template — they must stay a
  // plain internal one-liner, not pick up a stray status card from those vars.
  const vars = { ...brand, email: 'sarah@example.com', old_role: 'translator', new_role: 'reviewer', performed_by: 'Lianmawi' };
  const extras = buildEmailExtras(emailTemplates.role_modified.admin, vars);
  assert.deepEqual(extras, {});
});
