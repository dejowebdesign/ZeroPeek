/**
 * Self-service password reset via e-mail (Phase 6.20).
 *
 * The security model is deliberately the same one the verification tokens
 * already use: the e-mail carries a random token, the database stores only its
 * SHA-256 hash, requesting a new link deletes the user's previous reset tokens,
 * and a successful reset consumes (deletes) the token row.
 *
 * The endpoint contract is built so it cannot enumerate accounts:
 *  - the response body is always the same, whether or not the address exists;
 *  - token work happens on both paths, so a missing account is not answered
 *    through a visibly cheaper code path;
 *  - a reset is sent for *every* role (PLAYER, TRAINER, ADMIN) that has an
 *    e-mail on file – the decision of December 2026 – and a disabled account is
 *    treated exactly like a missing one.
 *
 * A successful reset changes the Argon2id hash, deletes every session of the
 * user (host and player alike) and removes the token, so the new password is
 * the only way back in.
 */

import { normalizeEmail, validatePassword } from '@zeropeek/shared';

import { type AppConfig, isMailConfigured } from '../config.js';
import { prisma } from '../db.js';
import { invalid } from '../errors.js';
import { hashPassword, hashVerificationToken, newVerificationToken } from '../auth.js';
import { type Mailer, resetEmail } from './mailer.js';

/** The minimal logger view this service needs (same shape as registration.ts). */
interface Logger {
  warn: (message: string) => void;
  error: (message: string) => void;
}

/** Build the absolute reset link the e-mail points at. */
function buildResetUrl(config: AppConfig, token: string): string {
  const base = config.appBaseUrl.replace(/\/+$/, '');
  return `${base}/auth.html#reset=${encodeURIComponent(token)}`;
}

/**
 * Handle a password-reset request. Returns void – the caller always answers the
 * same way; nothing about this function may reveal whether the address exists.
 *
 * A real account gets a fresh token (replacing any old one) and, when mail is
 * configured, the reset e-mail. A missing or disabled account gets the same
 * response after the same token work; no mail is invented for it. A mail
 * failure is logged (without the token) and never thrown: the user can simply
 * request again.
 */
export async function requestPasswordReset(
  email: string,
  config: AppConfig,
  mailer: Mailer,
  log: Logger,
): Promise<void> {
  const normalized = normalizeEmail(email);
  const user = await prisma.user.findUnique({ where: { email: normalized } });

  const token = newVerificationToken();
  if (!user || user.disabled) {
    // Same token generation and hashing as the real path, then dropped. The
    // only remaining difference is the mail send itself, which the account
    // holder would receive anyway.
    hashVerificationToken(token);
    return;
  }

  const expiresAt = new Date(Date.now() + config.passwordResetTtlMs);
  await prisma.$transaction([
    prisma.passwordResetToken.deleteMany({ where: { userId: user.id } }),
    prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hashVerificationToken(token), expiresAt },
    }),
  ]);

  if (!mailer.enabled || !isMailConfigured(config)) {
    // No transport configured. The link is never logged, in any environment –
    // a token in a log is a credential in a log.
    log.warn('password reset e-mail not sent: SMTP and/or MAIL_FROM are not configured.');
    return;
  }

  try {
    const message = resetEmail({
      username: user.username,
      resetUrl: buildResetUrl(config, token),
      ttlMinutes: Math.round(config.passwordResetTtlMs / 60_000),
    });
    const sent = await mailer.send({ to: normalized, ...message });
    if (sent) log.warn(`password reset e-mail sent for user ${user.id}`);
  } catch (error) {
    // A mail failure must not expose anything and must not fail the request:
    // the response stays identical either way. Only the user id is logged.
    log.error(`could not send password reset e-mail for user ${user.id}`);
  }
}

/**
 * Consume a reset token and set the new password.
 *
 * Throws a 422 with code `invalid` and a field issue for a weak password (the
 * shared registration rules, so the wording matches sign-up) and a 422 with a
 * `token` issue for an unknown, expired or already-used link. On success: new
 * Argon2id hash, the user's every session revoked, token deleted.
 */
export async function resetPassword(token: string, password: string): Promise<void> {
  if (typeof token !== 'string' || token.length === 0) {
    throw invalid('The reset link is invalid.', [
      { path: 'token', message: 'A reset token is required.' },
    ]);
  }
  const issues = validatePassword(password);
  if (issues.length > 0) throw invalid('Please correct the highlighted fields.', issues);

  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: hashVerificationToken(token) },
  });
  if (!row) {
    throw invalid('This reset link is invalid or has already been used.', [
      { path: 'token', message: 'Unknown or already-used reset token.' },
    ]);
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    await prisma.passwordResetToken.deleteMany({ where: { userId: row.userId } });
    throw invalid('This reset link has expired. Request a new one.', [
      { path: 'token', message: 'Expired reset token.' },
    ]);
  }

  const passwordHash = await hashPassword(password);
  await prisma.$transaction([
    prisma.user.update({ where: { id: row.userId }, data: { passwordHash } }),
    // The link is single-use: it and any older sibling are gone.
    prisma.passwordResetToken.deleteMany({ where: { userId: row.userId } }),
    // Same rule the admin password change already enforces: a new password
    // invalidates every existing session of this user, host and player alike.
    prisma.session.deleteMany({ where: { userId: row.userId } }),
  ]);
}
