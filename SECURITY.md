# Security Policy

## Supported version

Only the latest `main` branch is supported. Deployments run from source via
`docker compose up -d --build`, so always deploy the current `main`.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security problems.**

Report vulnerabilities privately using GitHub's "Report a vulnerability"
button under **Security → Advisories → New draft security advisory** on this
repository, or contact the repository owner directly.

Include:

- a description of the issue and its impact,
- steps or a proof of concept to reproduce it,
- the affected file(s)/endpoint(s) if known.

You will receive an acknowledgement within 7 days. Fixes are released as
regular commits on `main`; you are welcome to test the fix and be credited in
the advisory.

## Scope

- The self-hosted Lidlr application (Next.js app, crawlers, admin dashboard).
- The Docker deployment files in this repository.

Out of scope: Lidl/Schwarz infrastructure, the LibreTranslate upstream image
itself, and vulnerabilities requiring attacker access to the host running the
containers.

## Security-relevant configuration

- `AUTH_SECRET` (required in production; 32+ random characters) — see README.
- `CRAWL_SECRET` — gates the machine-to-machine ingestion endpoints.
- `ADMIN_EMAILS` / `ADMIN_ROLES` — dashboard access and least-privilege roles.
