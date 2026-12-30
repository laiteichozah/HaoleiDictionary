# Active Devices review — local-only

Separate user-approved feature after administrator-security migration 091. Migration 092 adds an independent opaque public session identifier and country-only optional metadata. Users can list and revoke only their own active sessions, keep the current session, or sign out other sessions. No IP address, city, precise location, raw token, or token hash is returned. Country is obtained only from trusted platform metadata, not client-provided headers; an unavailable location is shown as unknown. Device identification is derived from browser user agent and may not identify a physical device. Existing sessions without metadata remain compatible.

Run only against a disposable synthetic local D1 fixture using the documented local setup; no external geolocation service or real account needed. A missing dashboard gate secret remains fail closed. No production, public release or data-rights change is authorized by this candidate.
