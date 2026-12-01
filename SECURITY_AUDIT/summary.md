# Security Audit Summary

## Status

Phase 0 (recon and threat model) is complete. No exploit or fix has been claimed at this phase.

## Findings by severity

| Severity | Count |
|---|---:|
| Critical | 0 |
| High | 0 |
| Medium | 1 |
| Low | 1 |
| Info | 0 |
| Open | 0 |
| Fixed | 2 |

## Phase 1 notes

- Confirmed no server-only secret was found in source or generated frontend bundles.
- The tracked `.env.development` and `.env.production` files were removed from Git tracking.
- Google Maps and Firebase API keys are public client identifiers, but they must remain restricted in provider consoles.
- Signing keystores and `key.properties` are not tracked; the Flutter worktree's existing keystore remains ignored.

## Manual actions

1. Restrict the Google Maps key by Android package/SHA-1, iOS bundle ID and exact web HTTP referrers.
2. Confirm the Razorpay live key secret and webhook secret exist only in backend environment variables.
3. Rotate any provider credential if it was ever placed in a real committed `.env`, source file or build artifact.
