/**
 * Every email Karevo sends, as plain text and simple HTML. No images, web
 * fonts or tracking: opening one loads nothing from anywhere. Codes stay out
 * of subjects and preview text, so they don't show on a locked phone's
 * notifications. Anything typed by a person (names, organisation names) goes
 * through `esc` before it reaches the HTML.
 */

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type PasswordChange = 'changed' | 'reset' | 'set';

const BRAND = '#3B00C5';
const INK = '#1B1530';
const SOFT = '#5B5675';
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/** One line, no control characters: for subjects and greetings built from typed names. */
function oneLine(value: string, max: number): string {
  return value.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

function greeting(name: string): string {
  const first = oneLine(name, 100).split(' ')[0]?.slice(0, 40);
  return first ? `Hi ${first},` : 'Hi,';
}

/* ---------- HTML building blocks ---------- */

const p = (html: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:24px;color:${INK}">${html}</p>`;
const small = (html: string) => `<p style="margin:0 0 16px;font-size:14px;line-height:21px;color:${SOFT}">${html}</p>`;

function codeBox(code: string): string {
  return (
    `<p style="margin:4px 0 24px"><span style="display:inline-block;padding:14px 22px;border-radius:14px;` +
    `background:#F1EDFF;color:${BRAND};font-size:32px;line-height:40px;font-weight:700;letter-spacing:8px;` +
    `font-family:'SFMono-Regular',Menlo,Consolas,monospace">${esc(code)}</span></p>`
  );
}

function button(href: string, label: string): string {
  const url = esc(href);
  return (
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:4px 0 20px"><tr>` +
    `<td style="border-radius:999px;background:${BRAND}">` +
    `<a href="${url}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:999px">${esc(label)}</a>` +
    `</td></tr></table>` +
    small(`Button not working? Copy this link into your browser:<br><a href="${url}" style="color:${BRAND};word-break:break-all">${url}</a>`)
  );
}

const link = (href: string, label: string) => `<a href="${esc(href)}" style="color:${BRAND};font-weight:600">${esc(label)}</a>`;

function layout(preview: string, body: string): string {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light">` +
    `<title>Karevo</title></head>` +
    `<body style="margin:0;padding:0;background:#F4F2FB;font-family:${FONT}">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preview)}</div>` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#F4F2FB"><tr><td align="center" style="padding:32px 16px">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:520px;background:#FFFFFF;border-radius:24px"><tr><td style="padding:32px 32px 16px;font-family:${FONT}">` +
    `<p style="margin:0 0 24px;font-size:22px;font-weight:700;letter-spacing:-0.3px;color:${BRAND}">Karevo</p>` +
    body +
    `</td></tr></table>` +
    `<p style="margin:16px 0 0;font-size:12px;line-height:18px;color:${SOFT};font-family:${FONT}">` +
    `Karevo &middot; Your health, in your hands.<br>Karevo will never ask for your password or a code by phone, chat or email.</p>` +
    `</td></tr></table></body></html>`
  );
}

/* ---------- The emails ---------- */

export function signupCode(to: string, code: string, minutes: number): OutgoingMail {
  return {
    to,
    subject: 'Your Karevo sign-up code',
    text: [
      'Here is your code to finish creating your Karevo account:',
      '',
      code,
      '',
      `It expires in ${minutes} minutes. Don't share it with anyone.`,
      '',
      "If you didn't try to create a Karevo account, ignore this email. No account is made without this code.",
    ].join('\n'),
    html: layout(
      'Finish creating your Karevo account',
      p('Here is your code to finish creating your Karevo account:') +
        codeBox(code) +
        p(`It expires in ${minutes} minutes. Don't share it with anyone.`) +
        small("If you didn't try to create a Karevo account, ignore this email. No account is made without this code."),
    ),
  };
}

export function signinCode(to: string, name: string, code: string, minutes: number, forgotUrl: string): OutgoingMail {
  return {
    to,
    subject: 'Your Karevo sign-in code',
    text: [
      greeting(name),
      '',
      'To finish signing in, enter this code:',
      '',
      code,
      '',
      `We ask once, to confirm this email address is yours. The code expires in ${minutes} minutes. Don't share it with anyone.`,
      '',
      `Didn't just sign in? Someone may know your password. Reset it now: ${forgotUrl}`,
    ].join('\n'),
    html: layout(
      'Confirm your email to finish signing in',
      p(esc(greeting(name))) +
        p('To finish signing in, enter this code:') +
        codeBox(code) +
        p(`We ask once, to confirm this email address is yours. The code expires in ${minutes} minutes. Don't share it with anyone.`) +
        small(`Didn't just sign in? Someone may know your password. ${link(forgotUrl, 'Reset it now')}.`),
    ),
  };
}

export function accountExists(to: string, name: string, signInUrl: string, forgotUrl: string): OutgoingMail {
  return {
    to,
    subject: 'You already have a Karevo account',
    text: [
      greeting(name),
      '',
      'Someone, hopefully you, tried to create a Karevo account with this email address. You already have one, so nothing new was created.',
      '',
      `Sign in: ${signInUrl}`,
      `Forgotten your password? Reset it: ${forgotUrl}`,
      '',
      "If this wasn't you, ignore this email. Your account hasn't changed.",
    ].join('\n'),
    html: layout(
      'You already have a Karevo account with this email',
      p(esc(greeting(name))) +
        p('Someone, hopefully you, tried to create a Karevo account with this email address. You already have one, so nothing new was created.') +
        button(signInUrl, 'Sign in') +
        p(`Forgotten your password? ${link(forgotUrl, 'Reset it')}.`) +
        small("If this wasn't you, ignore this email. Your account hasn't changed."),
    ),
  };
}

export function passwordReset(to: string, name: string, resetUrl: string, minutes: number, setPassword: boolean, account = 'Karevo account'): OutgoingMail {
  const intro = setPassword
    ? 'You sign in to Karevo with Google. Use this link to also set a password, so you can sign in with your email:'
    : `Use this link to choose a new password for your ${account}:`;
  const after = `It works once, for ${minutes} minutes. Saving a new password signs you out on every device.`;
  const ignore = "If you didn't ask for this, ignore this email. Your password stays the same.";
  return {
    to,
    subject: setPassword ? 'Set a password for your Karevo account' : 'Reset your Karevo password',
    text: [greeting(name), '', intro, '', resetUrl, '', after, '', ignore].join('\n'),
    html: layout(
      setPassword ? 'Set a password for Karevo' : 'Choose a new Karevo password',
      p(esc(greeting(name))) + p(intro) + button(resetUrl, setPassword ? 'Set a password' : 'Choose a new password') + p(after) + small(ignore),
    ),
  };
}

export function passwordChanged(to: string, name: string, how: PasswordChange, forgotUrl: string, account = 'Karevo account'): OutgoingMail {
  const what = {
    changed: 'The password for your Karevo account was just changed, and your other devices were signed out.',
    reset: `The password for your ${account} was just reset, and you were signed out on every device.`,
    set: 'A password was just added to your Karevo account. You can now also sign in with your email and password.',
  }[how];
  return {
    to,
    subject: how === 'set' ? 'A password was added to your Karevo account' : 'Your Karevo password was changed',
    text: [greeting(name), '', what, '', "If this was you, there's nothing else to do.", '', `If it wasn't, reset your password now: ${forgotUrl}`].join(
      '\n',
    ),
    html: layout(
      'A change to how you sign in to Karevo',
      p(esc(greeting(name))) + p(what) + p("If this was you, there's nothing else to do.") + p(`If it wasn't, ${link(forgotUrl, 'reset your password now')}.`),
    ),
  };
}

/** A staff member signed in with a backup code (D-43). */
export function orgBackupCodeUsed(to: string, name: string, left: number, securityUrl: string, resetUrl: string): OutgoingMail {
  const what = 'Someone just signed in to your Karevo organisation account with one of your backup codes.';
  const remaining = left === 0 ? 'You have no backup codes left. Create new ones now.' : `You have ${left} backup code${left === 1 ? '' : 's'} left.`;
  const lostPhone = 'If you lost your phone, set up two-factor on your new phone and create new backup codes in Account security:';
  const notYou = "If this wasn't you, reset your password now and ask an admin at your organisation to reset your two-factor:";
  return {
    to,
    subject: 'A backup code was used to sign in to Karevo',
    text: [greeting(name), '', what, remaining, '', lostPhone, securityUrl, '', notYou, resetUrl].join('\n'),
    html: layout(
      'A backup code was used to sign in',
      p(esc(greeting(name))) + p(what) + p(remaining) + p(`${lostPhone} ${link(securityUrl, 'Account security')}.`) + p(`${notYou} ${link(resetUrl, 'reset your password')}.`),
    ),
  };
}

/** An organisation sign-up with an address that already belongs to someone's organisation account. */
export function orgAccountExists(to: string, name: string, signInUrl: string): OutgoingMail {
  const intro =
    'Someone, hopefully you, tried to register an organisation on Karevo with this email address. It already belongs to an organisation account, so nothing new was created.';
  const help =
    'If you were invited to a team and have not joined yet, open the link in your invite email. To register a different organisation, use another work email.';
  const ignore = "If this wasn't you, ignore this email. Nothing has changed.";
  return {
    to,
    subject: 'You already have a Karevo organisation account',
    text: [greeting(name), '', intro, '', `Sign in: ${signInUrl}`, '', help, '', ignore].join('\n'),
    html: layout(
      'This email already has an organisation account',
      p(esc(greeting(name))) + p(intro) + button(signInUrl, 'Sign in') + p(help) + small(ignore),
    ),
  };
}

export type OrgReviewOutcome = 'approved' | 'changes' | 'rejected';

/** Tells an organisation's admins what Karevo decided. `message` is what the reviewer wrote for them. */
export function orgReview(to: string, name: string, orgName: string, outcome: OrgReviewOutcome, url: string, message?: string): OutgoingMail {
  const org = oneLine(orgName, 120);
  const { subject, intro, action } = {
    approved: {
      subject: `${org} is verified on Karevo`,
      intro: `We checked your documents and ${org} is now verified. You can invite your team, check patients in and request records.`,
      action: 'Open your dashboard',
    },
    changes: {
      subject: `${org}: we need something from you`,
      intro: `We looked at the documents for ${org} and need a change before we can verify it. Sign in, update it and submit again.`,
      action: 'Update your documents',
    },
    rejected: {
      subject: `${org} was not verified on Karevo`,
      intro: `We could not verify ${org}, so its staff can't sign in. If you think this is a mistake, contact Karevo.`,
      action: null,
    },
  }[outcome];
  return {
    to,
    subject,
    text: [
      greeting(name),
      '',
      intro,
      ...(message ? ['', 'From our team:', message] : []),
      ...(action ? ['', `${action}: ${url}`] : []),
    ].join('\n'),
    html: layout(
      subject,
      p(esc(greeting(name))) +
        p(esc(intro)) +
        (message ? p(`<strong>From our team:</strong><br>${esc(message).replace(/\n/g, '<br>')}`) : '') +
        (action ? button(url, action) : ''),
    ),
  };
}

/** Karevo support replied. The reply stays in the app: it may hold health details. */
export function supportReply(to: string, name: string, ref: number, url: string): OutgoingMail {
  const intro = `Karevo support has replied to your request #${ref}. To keep your details private, the reply isn't in this email.`;
  const ignore = 'Sign in to Karevo to read it and reply.';
  return {
    to,
    subject: `Karevo support replied to your request #${ref}`,
    text: [greeting(name), '', intro, '', url, '', ignore].join('\n'),
    html: layout(`A reply to your request #${ref}`, p(esc(greeting(name))) + p(esc(intro)) + button(url, 'Read the reply') + small(ignore)),
  };
}

/**
 * An organisation asked to see the patient's records (D-45). Names the
 * organisation, never the reason it gave: that can hold health details.
 */
export function recordRequest(to: string, name: string, orgName: string, url: string): OutgoingMail {
  const org = oneLine(orgName, 120);
  const intro = `${org} asked to see your Karevo records.`;
  const next = 'Open Karevo to approve or decline. Nothing is shared until you approve.';
  const unknown = "Don't recognise this organisation? Decline the request.";
  return {
    to,
    subject: `${org} asked to see your records`,
    text: [greeting(name), '', intro, next, '', url, '', unknown].join('\n'),
    html: layout(`${org} asked to see your records`, p(esc(greeting(name))) + p(esc(intro)) + p(esc(next)) + button(url, 'Review the request') + small(esc(unknown))),
  };
}

/** A browser this account hasn't used before signed in (D-45). */
export function newSignIn(to: string, name: string, device: string, when: string, url: string): OutgoingMail {
  const intro = `Someone signed in to your Karevo account on ${oneLine(device, 80)}, ${when}.`;
  const yours = "If this was you, there's nothing to do.";
  const notYou = "If it wasn't you, change your password now and sign out the devices you don't recognise.";
  return {
    to,
    subject: 'New sign-in to your Karevo account',
    text: [greeting(name), '', intro, '', yours, notYou, '', url].join('\n'),
    html: layout('New sign-in to your Karevo account', p(esc(greeting(name))) + p(esc(intro)) + p(esc(yours)) + p(esc(notYou)) + button(url, 'Check your devices')),
  };
}

/** A Karevo staff member was added to the admin team. */
export function adminInvite(to: string, name: string, inviteUrl: string): OutgoingMail {
  const intro = "You've been added to Karevo's admin team. Accept the invite to choose your password.";
  const mfa = "The first time you sign in, you'll set up an authenticator app. You need it every time you sign in.";
  const ignore = "The link works once, for 7 days. If you weren't expecting this invite, ignore this email.";
  return {
    to,
    subject: "You're invited to the Karevo admin team",
    text: [greeting(name), '', intro, '', inviteUrl, '', mfa, '', ignore].join('\n'),
    html: layout('Join the Karevo admin team', p(esc(greeting(name))) + p(esc(intro)) + button(inviteUrl, 'Accept the invite') + p(esc(mfa)) + small(ignore)),
  };
}

export function orgInvite(to: string, name: string, orgName: string, inviteUrl: string): OutgoingMail {
  const org = oneLine(orgName, 120);
  const intro = `${org} has added you to its team on Karevo. Accept the invite to choose your password and sign in.`;
  const ignore = "The link works once. If you weren't expecting this invite, ignore this email.";
  return {
    to,
    subject: `You're invited to ${org} on Karevo`,
    text: [greeting(name), '', intro, '', inviteUrl, '', ignore].join('\n'),
    html: layout(`Join ${org} on Karevo`, p(esc(greeting(name))) + p(esc(intro)) + button(inviteUrl, 'Accept the invite') + small(ignore)),
  };
}
