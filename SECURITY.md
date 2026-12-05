# Security Policy

<!--
  Created once by strutvane-tooling (canonical/SECURITY.md). This repo owns this file: sync never
  overwrites it. Keep the reporting route private; never ask for reports in public issues.
-->

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately through GitHub: open the **Security** tab of this repository and choose
**Report a vulnerability** (a private security advisory). Only the maintainers can see it.

Please include the affected version, what an attacker can do, and the steps or code to reproduce
it. If you are unsure whether something is a vulnerability, report it anyway.

We aim to:
- acknowledge your report within **48 hours**;
- give an initial assessment within **5 business days**;
- release a fix for high or critical issues within **14 days** where feasible, with coordinated
  disclosure and credit to you (unless you prefer to stay anonymous).

## Supported versions

Before 1.0, only the newest release on npm (`latest`) gets security fixes. Upgrade to it before
reporting, if you can. The support policy after 1.0 is in the Strutvane hub:
https://github.com/vishwajit-vm/strutvane/blob/main/docs/19-production-readiness.md

## How we keep this package safe

- Every release is staged by CI with npm provenance and approved by a maintainer with 2FA.
- CI runs CodeQL, a dependency review on pull requests, `npm audit`, registry signature checks and
  a secrets scan on every change.
- The package's threat model is in [THREAT-MODEL.md](THREAT-MODEL.md).
