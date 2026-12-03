# ADR-0018: Two-factor for head-office roles: enrolment, replacement, reset, lockout

**Status:** accepted · **Date:** 2026-12-03 · **Supersedes:** the two-factor part of ADR-0004

## Context

ADR-0004 made TOTP mandatory for admin roles. The implementation had gaps that made it unsafe to rely on and impossible to switch on:

- Any logged-in session could call `POST /auth/totp/enroll`, which overwrote the secret and cleared the verified flag. A stolen session could switch the second factor off.
- With enforcement on, a user without an authenticator was refused at login, but enrolling needed a session. Enforcing it would have locked every new admin out.
- Refreshing a session never checked the second factor, and granting a role did not end the user's sessions. A password-only centre user who was granted Super Admin got an admin token at the next refresh, with no second factor, for up to 30 days.
- Password login had no lockout at all.

## Decision

**Who.** All six head-office roles: Reviewer, Ops, Finance, ESM Manager, Sales/BD, Super Admin. Centre and contractor users sign in with a password alone.

**Enforcement.** In strict mode (ADR-0017) it is always on and cannot be turned off: no head-office session without a verified authenticator. Login answers 401 with code `MFA_ENROLLMENT_REQUIRED` for a head-office user who has none.

**First enrolment is tied to the user's mailbox.** A user gets in for the first time through the emailed set-password link. Redeeming it returns, for a head-office user with no verified authenticator, a one-time enrolment token: hashed at rest, valid 30 minutes, used up by activation. `POST /auth/totp/enrollment/start` and `/complete` accept that token and nothing else. There is deliberately no "email and password" way to enrol: with one, a stolen password on a not-yet-enrolled account would be a complete takeover with the attacker's device.

A user who is already enrolled gets no token when they set a password. Resetting a password is not a way to replace a second factor.

**Replacing an authenticator needs the current one.** The session endpoint `POST /auth/totp/enroll` requires a valid current code when an authenticator is already verified, and is for portal users only. Activating the new one ends all the user's sessions.

**Lost device: a Super Admin resets it.** `POST /identity/users/{id}/totp/reset` clears the secret, ends the user's sessions, invalidates outstanding enrolment tokens, writes an audit row, and emails a set-password link; the user enrols again as if new. Nobody can reset their own. The last Super Admin losing their device is handled by a documented, audited database procedure, so keep at least two.

**No head-office token by a side door.**

- Refresh re-reads roles, so it re-checks the second factor: with enforcement on, a head-office user without a verified authenticator is refused.
- Granting any head-office role ends the user's sessions.

**Lockout, shaped by who can trigger it.**

- *Wrong authenticator codes* are counted only after a correct password, and lock the account for 15 minutes after 5. Only someone who already has the password can get there. Sending no code at all is the first step of a two-step login form and is not counted.
- *Wrong passwords* can be typed by anyone who knows an email address, so a low ceiling would be a way to keep the owner locked out. The ceiling is 20 in 15 minutes; reaching it locks the account for 15 minutes and writes an `auth.account_locked` audit row at the Super Admin tier. The per-address rate limiter is the everyday brake.
- *A locked account answers exactly like a wrong password or a wrong code.* The lock cannot be detected or probed from outside. The sign-in-code path, which used to answer "locked", now answers "invalid code" as well.
- A successful login clears the counters.

**Failed logins for an unknown email record a keyed hash of the address,** never the text typed. Audit rows are permanent, and a bare hash of an email is reversible by guessing; the key keeps repeated attempts on one address correlatable.

## Consequences

- Enforcement can now be switched on, and is on in production. Every head-office user needs an authenticator before their first session.
- An existing head-office user with a password but no authenticator cannot log in once enforcement is on. A Super Admin sends them a reset link (password reset or two-factor reset); redeeming it yields the enrolment token.
- Bringing up a new environment needs a first Super Admin who can receive the set-password email. The development seed's accounts cannot be used in production.
- "Sessions ended" means refresh tokens are revoked. An access token already issued stays valid until it expires, up to 15 minutes, because access tokens are not checked against the database on each request.
- A user who starts replacing their authenticator and abandons it has no verified authenticator and, under enforcement, cannot log in again until a Super Admin resets them.
- The authenticator secret is stored unencrypted. The schema comment that said otherwise is corrected. Encrypting it needs key management and a data migration, and is not done here.
- There are no recovery codes. A lost device always goes through a Super Admin.
- Progressive delay on wrong passwords is not implemented; the per-address limiter (5 a minute) and the ceiling are the controls.
