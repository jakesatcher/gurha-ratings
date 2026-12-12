'use strict';

// Every email the app sends: subject, plain text and branded HTML (inline styles for email clients).
const config = require('../config');
const { escapeHtml: esc } = require('./mailer');

const NAVY = '#0a1f44';
const RED = '#c8102e';
const GOLD = '#f2c200';

function layout({ preheader, heading, body, footer }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:#e7f0f7;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader || '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e7f0f7"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
    <tr><td style="background:${NAVY};border-top:4px solid ${GOLD};border-bottom:4px solid ${RED};border-radius:12px 12px 0 0;padding:16px 22px">
      <span style="display:inline-block;width:18px;height:12px;border-radius:50%;background:#000;box-shadow:0 2px 0 #000;vertical-align:middle;margin-right:8px"></span>
      <span style="color:#fff;font-weight:800;font-size:20px;letter-spacing:2px;vertical-align:middle">GURHA</span>
      <span style="color:#9fb7e0;font-weight:600;font-size:13px;letter-spacing:2px;vertical-align:middle;margin-left:4px">RATINGS</span>
    </td></tr>
    <tr><td style="background:#ffffff;padding:24px 22px 8px;border-radius:0 0 12px 12px;line-height:1.55;font-size:15px">
      <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:${NAVY};text-transform:uppercase;letter-spacing:.5px">${esc(heading)}</h1>
      ${body}
      <div style="height:6px;background:${GOLD};border-radius:3px;margin:22px 0 14px"></div>
      <p style="margin:0 0 14px;font-size:12px;color:#64748b">${footer || `Greer Upstate Recreational Hockey League · <a href="${config.appUrl}" style="color:#64748b">${esc(config.appUrl.replace(/^https?:\/\//, ''))}</a>`}</p>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

const p = (html) => `<p style="margin:0 0 14px">${html}</p>`;
const button = (href, label) =>
  `<p style="margin:18px 0"><a href="${href}" style="display:inline-block;background:${RED};color:#ffffff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:8px;text-transform:uppercase;letter-spacing:1px">${esc(label)}</a></p>`;
const codeBox = (code) =>
  `<div style="margin:18px 0;padding:14px;background:#0b1426;border-radius:10px;text-align:center"><span style="font-family:'SFMono-Regular',Consolas,Menlo,monospace;font-size:34px;font-weight:700;letter-spacing:10px;color:#ffb000">${esc(code)}</span></div>`;
const securityFooter = `You're receiving this because of activity on your GURHA Ratings account. If this wasn't you, reset your password at <a href="${config.appUrl}/forgot" style="color:#64748b">${esc(config.appUrl.replace(/^https?:\/\//, ''))}/forgot</a> and tell an admin.`;

// ---------- Sign-in codes ----------

function code({ code: c, purpose, minutes }) {
  const enrolling = purpose === 'enroll';
  return {
    kind: enrolling ? 'code_enroll' : 'code_login',
    subject: `${c} is your GURHA Ratings code`,
    text: `Your GURHA Ratings ${enrolling ? 'setup' : 'sign-in'} code is ${c}\n\nIt expires in ${minutes} minutes. Never share it — admins will never ask for it.\nIf you didn't try to sign in, you can ignore this email.`,
    html: layout({
      preheader: `Your code expires in ${minutes} minutes.`,
      heading: enrolling ? 'Confirm your email' : 'Your sign-in code',
      body:
        p(enrolling ? 'Enter this code to turn on email codes for two-step verification:' : 'Enter this code to finish signing in:') +
        codeBox(c) +
        p(`It expires in <strong>${minutes} minutes</strong>. Never share it; admins will never ask for it.`) +
        p('<span style="color:#64748b;font-size:13px">Didn\'t try to sign in? You can ignore this email. Your password is still required.</span>'),
      footer: securityFooter,
    }),
  };
}

// ---------- Access requests ----------

function accessRequested({ name, email, note, pendingCount, repeat = false, previousStatus = null, requestedRole = 'rater' }) {
  const roleLabel = requestedRole === 'player' ? 'Player (read only)' : 'Rater';
  const again = repeat ? (previousStatus === 'rejected' ? ' again (previously not approved)' : ' again (still waiting)') : '';
  return {
    kind: 'access_requested',
    subject: `Access request${repeat ? ' (repeat request)' : ''}: ${name}`,
    text: `${name} (${email}) requested ${roleLabel} access${again}.${note ? `\n\n"${note}"` : ''}\n\n${pendingCount} request(s) waiting. Review: ${config.appUrl}/admin/users\n\nTurn these alerts off on your account page.`,
    html: layout({
      preheader: `${name} wants to become a rater.`,
      heading: 'New access request',
      body:
        p(`<strong>${esc(name)}</strong> (${esc(email)}) requested <strong>${esc(roleLabel)}</strong> access${esc(again)}.`) +
        (note ? `<blockquote style="margin:0 0 14px;padding:10px 14px;background:#f1f5f9;border-left:4px solid ${NAVY};border-radius:6px">${esc(note)}</blockquote>` : '') +
        p(`${pendingCount} request${pendingCount === 1 ? ' is' : 's are'} waiting for review.`) +
        button(`${config.appUrl}/admin/users`, 'Review requests'),
      footer: `You get these because you're a GURHA Ratings admin. Turn them off on <a href="${config.appUrl}/account" style="color:#64748b">your account page</a>.`,
    }),
  };
}

function accessApproved({ name, role = 'rater' }) {
  const viewer = role === 'player' || role === 'captain';
  const what = viewer
    ? 'You have <strong>Player</strong> access: you can browse every league, team and player and see their ratings.'
    : role === 'admin'
      ? 'You have <strong>Admin</strong> access.'
      : 'You have <strong>Rater</strong> access: you can browse every league, team and player and submit ratings.';
  return {
    kind: 'access_approved',
    subject: "You're approved for GURHA Ratings",
    text: `Hi ${name},\n\nYour ${viewer ? 'Player' : role === 'admin' ? 'Admin' : 'Rater'} access to GURHA Ratings has been approved. Sign in at ${config.appUrl}/login\n\nOn your first sign-in you'll set up two-step verification (an authenticator app or email codes).${viewer ? '' : '\n\nRate what you see — not what you think.'}`,
    html: layout({
      preheader: `Your ${viewer ? 'player' : role === 'admin' ? 'admin' : 'rater'} access is ready.`,
      heading: "You're approved!",
      body:
        p(`Hi ${esc(name)},`) +
        p(`Your access to GURHA Ratings has been approved. ${what}`) +
        button(`${config.appUrl}/login`, 'Sign in') +
        p("On your first sign-in you'll set up two-step verification with an authenticator app or email codes.") +
        (viewer ? '' : p('<em>Rate what you see — not what you think.</em>')),
    }),
  };
}

function accessRejected({ name }) {
  return {
    kind: 'access_rejected',
    subject: 'Your GURHA Ratings access request',
    text: `Hi ${name},\n\nYour request for access to GURHA Ratings wasn't approved. If you think this is a mistake, contact a GURHA admin.`,
    html: layout({
      preheader: 'An update on your access request.',
      heading: 'Access request update',
      body: p(`Hi ${esc(name)},`) + p("Your request for access to GURHA Ratings wasn't approved. If you think this is a mistake, contact a GURHA admin."),
    }),
  };
}

// ---------- Rating appeals ----------

function ratingContest({ playerName, teams, name, email, relationship, currentLevel, requestedLevel, reevaluation, message, reviewUrl, openCount }) {
  const levels = `Current rating: ${currentLevel || 'not rated yet'}. Thinks it should be: ${requestedLevel}.`;
  const reeval = reevaluation ? `Reevaluation requested at their next game: ${reevaluation}.` : '';
  return {
    kind: 'rating_contest',
    subject: `Rating appeal${reevaluation ? ' + reevaluation request' : ''}: ${playerName}`,
    text: `${name} (${email})${relationship ? `, ${relationship},` : ''} is appealing ${playerName}'s rating${teams ? ` (${teams})` : ''}.\n${levels}${reeval ? `\n${reeval}` : ''}\n\n"${message}"\n\n${openCount} open appeal(s). Review: ${reviewUrl}\nReply to this email to answer ${name}.`,
    html: layout({
      preheader: `${name} is appealing ${playerName}'s rating.`,
      heading: reevaluation ? 'Rating appeal & reevaluation request' : 'Rating appeal',
      body:
        p(`<strong>${esc(name)}</strong> (${esc(email)})${relationship ? `, ${esc(relationship)},` : ''} is appealing <strong>${esc(playerName)}</strong>'s rating${teams ? ` (${esc(teams)})` : ''}.`) +
        p(`Current rating: <strong>${esc(currentLevel || 'not rated yet')}</strong> · Thinks it should be: <strong>${esc(requestedLevel)}</strong>`) +
        (reevaluation ? p(`<strong>Reevaluation requested</strong> at their next game: <strong>${esc(reevaluation)}</strong>`) : '') +
        `<blockquote style="margin:0 0 14px;padding:10px 14px;background:#f1f5f9;border-left:4px solid ${NAVY};border-radius:6px;white-space:pre-wrap">${esc(message)}</blockquote>` +
        p(`${openCount} open appeal${openCount === 1 ? '' : 's'}. Reply to this email to answer ${esc(name)}.`) +
        button(reviewUrl, 'Review appeals'),
      footer: `You get these because you're a GURHA Ratings admin. Turn them off on <a href="${config.appUrl}/account" style="color:#64748b">your account page</a>.`,
    }),
  };
}

// A committee member's reply to a rating appeal, sent from Admin → Appeals.
function appealReply({ name, playerName, body, appealMessage, appealDate, adminName }) {
  const quoted = appealMessage.split('\n').map((l) => `> ${l}`).join('\n');
  return {
    kind: 'appeal_reply',
    text: `Hi ${name},\n\n${body}\n\n${adminName ? `${adminName}\n` : ''}GURHA rating committee\n\nReply to this email to respond.\n\nYour appeal for ${playerName}${appealDate ? ` (${appealDate})` : ''}:\n${quoted}`,
    html: layout({
      preheader: `About your rating appeal for ${playerName}`,
      heading: 'About your rating appeal',
      body:
        p(`Hi ${esc(name)},`) +
        `<div style="margin:0 0 14px;white-space:pre-wrap">${esc(body)}</div>` +
        p(`${adminName ? `${esc(adminName)}<br>` : ''}GURHA rating committee`) +
        p('<span style="color:#64748b;font-size:13px">Reply to this email to respond.</span>') +
        `<p style="margin:18px 0 6px;font-size:13px;color:#64748b">Your appeal for ${esc(playerName)}${appealDate ? ` (${esc(appealDate)})` : ''}:</p>` +
        `<blockquote style="margin:0 0 14px;padding:10px 14px;background:#f1f5f9;border-left:4px solid ${NAVY};border-radius:6px;white-space:pre-wrap;color:#334155;font-size:14px">${esc(appealMessage)}</blockquote>`,
      footer: `Greer Upstate Recreational Hockey · <a href="${config.appUrl}/how-it-works" style="color:#64748b">How ratings work</a>`,
    }),
  };
}

// A new-rating request from the public or a player.
function ratingRequested({ playerName, listed, teams, name, email, nextGame, message, reviewUrl, openCount }) {
  return {
    kind: 'rating_request',
    subject: `Rating request: ${playerName}`,
    text: `${name} (${email}) is asking for a new rating for ${playerName}${teams ? ` (${teams})` : ''}${listed ? '' : ' (not listed yet)'}.${nextGame ? `\nNext game: ${nextGame}.` : ''}${message ? `\n\n"${message}"` : ''}\n\n${openCount} open request(s). Review: ${reviewUrl}\nReply to this email to answer ${name}.`,
    html: layout({
      preheader: `${name} is asking for a rating for ${playerName}.`,
      heading: 'Rating request',
      body:
        p(`<strong>${esc(name)}</strong> (${esc(email)}) is asking for a new rating for <strong>${esc(playerName)}</strong>${teams ? ` (${esc(teams)})` : ''}${listed ? '' : ' <em>(not listed yet)</em>'}.`) +
        (nextGame ? p(`Next game: <strong>${esc(nextGame)}</strong>`) : '') +
        (message ? `<blockquote style="margin:0 0 14px;padding:10px 14px;background:#f1f5f9;border-left:4px solid ${NAVY};border-radius:6px;white-space:pre-wrap">${esc(message)}</blockquote>` : '') +
        p(`${openCount} open request${openCount === 1 ? '' : 's'}. Reply to this email to answer ${esc(name)}.`) +
        button(reviewUrl, 'Review requests'),
      footer: `You get these because you're a GURHA Ratings admin. Turn them off on <a href="${config.appUrl}/account" style="color:#64748b">your account page</a>.`,
    }),
  };
}

// ---------- Player accounts ----------

function verifyEmail({ name, link, hours }) {
  return {
    kind: 'verify_email',
    subject: 'Confirm your GURHA Ratings account',
    text: `Hi ${name},\n\nConfirm your email to finish creating your GURHA Ratings player account (link valid for ${hours} hours):\n${link}\n\nIf you didn't sign up, ignore this email.`,
    html: layout({
      preheader: 'One click to finish creating your account.',
      heading: 'Confirm your email',
      body:
        p(`Hi ${esc(name)},`) +
        p('Confirm your email to finish creating your GURHA Ratings player account.') +
        button(link, 'Confirm email') +
        p(`This link is valid for <strong>${hours} hours</strong>.`) +
        p(`<span style="color:#64748b;font-size:13px">If the button doesn't work, paste this into your browser:<br>${esc(link)}</span>`) +
        p("<span style=\"color:#64748b;font-size:13px\">Didn't sign up? Ignore this email and no account will be created.</span>"),
    }),
  };
}

function captainAssigned({ name, team, assignedBy }) {
  return {
    kind: 'captain_assigned',
    subject: `You're now captain of ${team} on GURHA Ratings`,
    text: `Hi ${name},\n\n${assignedBy} made you the captain of ${team} on GURHA Ratings. You can now add players to ${team} and edit their names and numbers from the team page: ${config.appUrl}/login\n\nCaptain accounts use two-step verification, so you'll set it up at your next sign-in.`,
    html: layout({
      preheader: `You can now manage the ${team} roster.`,
      heading: 'You are team captain',
      body:
        p(`Hi ${esc(name)},`) +
        p(`${esc(assignedBy)} made you the captain of <strong>${esc(team)}</strong>. You can now add players to the team and edit their names and numbers from the team page. Ratings can only be changed by the committee.`) +
        button(`${config.appUrl}/login`, 'Sign in') +
        p("Captain accounts use two-step verification, so you'll set it up at your next sign-in."),
    }),
  };
}

// ---------- Password & security ----------

function passwordReset({ link }) {
  return {
    kind: 'password_reset',
    subject: 'Reset your GURHA Ratings password',
    text: `Use this link to choose a new password (valid for 1 hour):\n${link}\n\nIf you didn't ask for this, ignore this email; your password won't change.`,
    html: layout({
      preheader: 'This link is valid for 1 hour.',
      heading: 'Reset your password',
      body:
        p('Someone (hopefully you) asked to reset your GURHA Ratings password.') +
        button(link, 'Choose a new password') +
        p('This link is valid for <strong>1 hour</strong> and can be used once.') +
        p(`<span style="color:#64748b;font-size:13px">If the button doesn't work, paste this into your browser:<br>${esc(link)}</span>`) +
        p("<span style=\"color:#64748b;font-size:13px\">Didn't ask for this? Ignore this email; your password won't change.</span>"),
    }),
  };
}

function securityNotice({ name, what }) {
  return {
    kind: 'security_notice',
    subject: `GURHA Ratings: ${what}`,
    text: `Hi ${name},\n\n${what} on your GURHA Ratings account.\n\nIf this was you, there's nothing to do. If it wasn't, reset your password now: ${config.appUrl}/forgot and tell an admin.`,
    html: layout({
      preheader: what,
      heading: 'Account security notice',
      body:
        p(`Hi ${esc(name)},`) +
        p(`<strong>${esc(what)}</strong> on your GURHA Ratings account.`) +
        p("If this was you, there's nothing to do. If it wasn't, reset your password right away and tell an admin.") +
        button(`${config.appUrl}/forgot`, 'Reset password'),
      footer: securityFooter,
    }),
  };
}

function test({ name }) {
  return {
    kind: 'test',
    subject: 'GURHA Ratings test email',
    text: `Hi ${name},\n\nThis is a test email from GURHA Ratings. If you're reading it, email delivery works.`,
    html: layout({
      preheader: 'Email delivery works.',
      heading: 'Test email',
      body: p(`Hi ${esc(name)},`) + p("This is a test from GURHA Ratings. If you're reading it, email delivery works. 🏒"),
    }),
  };
}


const FEEDBACK_KINDS = { idea: 'Idea or suggestion', problem: 'Something isn\'t working', question: 'Question', other: 'Other feedback' };

// Site feedback from a user or visitor, to admins.
function feedbackReceived({ name, email, category, page, message, reviewUrl, openCount }) {
  const kind = FEEDBACK_KINDS[category] || 'Feedback';
  return {
    kind: 'feedback_received',
    subject: `Site feedback (${kind.toLowerCase()}) from ${name}`,
    text: `${name} (${email}) sent feedback: ${kind}${page ? `\nAbout: ${page}` : ''}\n\n"${message}"\n\n${openCount} open feedback item(s). Reply from the site: ${reviewUrl}\nOr reply to this email to answer ${name} directly.`,
    html: layout({
      preheader: `${name}: ${message.slice(0, 80)}`,
      heading: kind,
      body:
        p(`<strong>${esc(name)}</strong> (${esc(email)}) sent feedback${page ? ` about <strong>${esc(page)}</strong>` : ''}.`) +
        `<blockquote style="margin:0 0 14px;padding:10px 14px;background:#f1f5f9;border-left:4px solid ${NAVY};border-radius:6px;white-space:pre-wrap">${esc(message)}</blockquote>` +
        p(`${openCount} open feedback item${openCount === 1 ? '' : 's'}. Reply from the site, or reply to this email to answer ${esc(name)} directly.`) +
        button(reviewUrl, 'Reply from the site'),
      footer: `You get these because you're a GURHA Ratings admin. Turn them off on <a href="${config.appUrl}/account" style="color:#64748b">your account page</a>.`,
    }),
  };
}

// An admin's reply to site feedback, sent from Admin → Feedback.
function feedbackReply({ name, body, original, sentDate, adminName }) {
  const quoted = original.split('\n').map((l) => `> ${l}`).join('\n');
  return {
    kind: 'feedback_reply',
    text: `Hi ${name},\n\n${body}\n\n${adminName ? `${adminName}\n` : ''}GURHA Ratings\n\nReply to this email to respond.\n\nYour feedback${sentDate ? ` (${sentDate})` : ''}:\n${quoted}`,
    html: layout({
      preheader: 'About your feedback on GURHA Ratings',
      heading: 'About your feedback',
      body:
        p(`Hi ${esc(name)},`) +
        `<div style="margin:0 0 14px;white-space:pre-wrap">${esc(body)}</div>` +
        p(`${adminName ? `${esc(adminName)}<br>` : ''}GURHA Ratings`) +
        p('<span style="color:#64748b;font-size:13px">Reply to this email to respond.</span>') +
        `<p style="margin:18px 0 6px;font-size:13px;color:#64748b">Your feedback${sentDate ? ` (${esc(sentDate)})` : ''}:</p>` +
        `<blockquote style="margin:0 0 14px;padding:10px 14px;background:#f1f5f9;border-left:4px solid ${NAVY};border-radius:6px;white-space:pre-wrap;color:#334155;font-size:14px">${esc(original)}</blockquote>`,
      footer: `Greer Upstate Recreational Hockey · <a href="${config.appUrl}/help" style="color:#64748b">User guide</a>`,
    }),
  };
}

module.exports = { layout, feedbackReceived, feedbackReply, FEEDBACK_KINDS, ratingContest, ratingRequested, appealReply, verifyEmail, captainAssigned, code, accessRequested, accessApproved, accessRejected, passwordReset, securityNotice, test };
