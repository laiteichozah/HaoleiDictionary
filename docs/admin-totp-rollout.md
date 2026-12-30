# Optional Authenticator 2FA review — local-only

Separate user-approved feature after migrations 091 and 092. Migration 093 adds opt-in TOTP enrolment, encrypted secret (AES-GCM with account-associated data), hashed one-use recovery codes and short-lived challenges, replay and attempt limits. Existing unenrolled accounts keep normal password login. Enrolled accounts cannot authenticate through MFA if the required encryption key is absent. Password reset preserves MFA and revokes outstanding challenges; setup, regeneration and disable require appropriate reauthentication/factor.

Manual Authenticator setup is supported; QR generation remains deferred until a vetted offline encoder is available. No external QR service or secret transmission. Never put real keys, recovery codes or enrolment secrets in repository files, logs or this archive. A synthetic ephemeral encryption key can be generated locally for isolated smoke tests; no production credentials or real account enrolment are included.

Run only against a fresh disposable local fixture and explicit loopback endpoints. The source candidate is not a deployment target. Real rollout requires separate owner approval and secure key management, quota/rollback review and coordinated migration/API/dashboard deployment.
