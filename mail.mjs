// mail.mjs — optional SMTP for password-reset codes (nodemailer). If SMTP_URL / SMTP_HOST is unset,
// send() returns { sent: false, reason: 'mail_not_configured' } and nothing is faked as delivered.
import nodemailer from 'nodemailer';
import { URL } from 'node:url';

function cfg() {
  const url = process.env.SMTP_URL || '';
  if (url) {
    try {
      const u = new URL(url);
      const secure = u.protocol === 'smtps:' || u.port === '465';
      return {
        host: u.hostname, port: +(u.port || (secure ? 465 : 587)),
        auth: u.username ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password || '') } : undefined,
        secure,
        from: process.env.MAIL_FROM || 'Dead Midway <noreply@localhost>',
      };
    } catch (e) { return null; }
  }
  if (process.env.SMTP_HOST) {
    const secure = process.env.SMTP_SECURE === '1' || process.env.SMTP_PORT === '465';
    return {
      host: process.env.SMTP_HOST, port: +(process.env.SMTP_PORT || 587),
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined,
      secure,
      from: process.env.MAIL_FROM || 'Dead Midway <noreply@localhost>',
    };
  }
  return null;
}

export function configured() { return !!cfg(); }

export async function send(to, subject, text) {
  const c = cfg();
  if (!c) return { sent: false, reason: 'mail_not_configured' };
  try {
    const { from, ...opt } = c;
    const t = nodemailer.createTransport(opt);
    await t.sendMail({ from, to, subject, text });
    return { sent: true };
  } catch (e) {
    console.log('mail send failed', e.message);
    return { sent: false, reason: 'mail_failed' };
  }
}

export function resetEmail(code) {
  return {
    subject: 'Your Dead Midway password reset code',
    text: 'Use this code in the game to set a new password (it expires in 1 hour):\n\n  ' + code + '\n\nIf you did not ask to reset your password, you can ignore this email. Your password stays the same.\n',
  };
}
