# Contributing to OvertCMS Studio

Thank you for your interest in contributing to OvertCMS Studio!

## Code of Conduct

All contributors and community members are expected to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Before Opening a Pull Request

1. For larger features or architectural changes, open an issue first to align on scope and design.
2. Keep pull requests focused and separate UI/frontend changes from Rust desktop backend changes when practical.
3. Run the local verification gates before pushing:

```bash
npm run typecheck
npm test
npm run build
cd src-tauri && cargo test
```

4. Do not commit secrets, credentials, bundled binaries (`src-tauri/resources/bin/`, `src-tauri/templates/`, `src-tauri/admin-dist/`), or third-party proprietary code.

## Licensing & Developer Certificate of Origin (DCO)

OvertCMS Studio is licensed under the [Apache License, Version 2.0](./LICENSE). Under Section 5 of Apache 2.0, any Contribution intentionally submitted for inclusion in this repository is licensed under Apache 2.0.

To confirm you have the legal right to submit your work, all commits must include a **Developer Certificate of Origin (DCO 1.1)** sign-off line (`git commit -s`):

```text
Signed-off-by: Your Name <your.email@example.com>
```

By adding `Signed-off-by`, you certify that:
- The contribution was created in whole or in part by you and you have the right to submit it under the Apache 2.0 license; or
- The contribution is based upon previous work covered by an appropriate open-source license and you have the right to submit the modified work; or
- The contribution was provided directly to you by someone who certified the above.

## Security Issues

Never open a public issue or pull request for security vulnerabilities. Follow [SECURITY.md](./SECURITY.md) instead.
