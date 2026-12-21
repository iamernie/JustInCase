# Security Policy

JustInCase is a personal fork of Project NOMAD by Crosstalk Solutions. This
policy covers the fork only; please do not send JustInCase reports upstream.

## Supported Versions

Only the latest released version of JustInCase receives security fixes. If
you are running an older release, please update before reporting an issue.

## Reporting a Vulnerability

**Please do not open a public issue for a security vulnerability.**

Report it privately using GitHub's private vulnerability reporting for this
fork:

1. Go to the [Security page](https://github.com/iamernie/JustInCase/security)
2. Click **Report a vulnerability**

This creates a private advisory that only the maintainer can see. It stays
private until a fix is available and is published.

### What to include

- The version of JustInCase you tested against, and the host OS
- Which component is affected (Command Center, installer, updater sidecar, a
  Supply Depot app, and so on)
- Steps to reproduce, ideally with the exact request or command
- What an attacker gains, and what access they need to start with
- Any suggested fix, if you have one

### What to expect

JustInCase is maintained by one person in their spare time, so there is no
guaranteed response time. There is no bug bounty program.

## Scope

### In scope

- Remote code execution, container escape, or privilege escalation on the host
- Any path where a remote party who is **not** on the local network can affect a
  JustInCase instance, including attacks delivered through a user's browser
- Unauthenticated access to data outside the JustInCase storage root
- Path traversal, SSRF that reaches beyond the intended target, or injection in
  the Command Center API
- Supply chain problems in the build and release pipeline
- Credentials or secrets committed to this repository

### Out of scope

Some things that look like vulnerabilities are deliberate design decisions for
an offline, single-appliance, local-network product:

- **No authentication on the Command Center.** This is intentional and
  documented in the [README](README.md#about-security). JustInCase is designed
  to be open on a trusted local network. If you need access control, use
  network-level controls.
- **Anything that requires exposing JustInCase directly to the internet.** This
  is explicitly unsupported and advised against.
- **Access by someone who is already on the local network.** Local network
  access is the trust boundary by design.
- **Requests to internal or private addresses.** JustInCase is expected to reach
  other hosts on the local network, so RFC1918 destinations are not treated as
  SSRF.
- Missing security headers, missing rate limits, or similar findings with no
  demonstrated impact on an appliance of this design.
- Vulnerabilities in third-party Supply Depot applications. Please report those
  to that application's own project, unless the issue is caused by how
  JustInCase configures or deploys the app.
- Findings from an automated scanner with no working proof of concept.

## Secrets in this Repository

If you believe a credential has been committed, report it privately using the
process above rather than opening an issue, so it can be rotated first.

The installer generates every database password and application key locally at
install time. The placeholder values in `install/management_compose.yaml` are
not real credentials.
