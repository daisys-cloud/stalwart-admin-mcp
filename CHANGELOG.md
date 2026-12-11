# Changelog

## 1.2.0 – 2026-12-11

- `set_out_of_office` / `disable_out_of_office` / `get_out_of_office`: automatic out-of-office reply for a mailbox, optionally for a period (JMAP VacationResponse)

## 1.1.0 – 2026-12-11

- `set_mailbox_forwarding` / `remove_mailbox_forwarding` / `get_mailbox_forwarding`: forward a mailbox with or without keeping a copy, via Stalwart mail rules; spam (score ≥ 50) is not forwarded by default
- `StalwartClient`: per-account objects (`accountId`) for list/create/update/destroy

## 1.0.0 – 2026-12-11

First public release.

- `unblock_ip`: remove an entry from the block list and reload it immediately
- `STALWART_DISABLED_TOOLS`: switch off single tools
- Tests for all changing tools against an in-memory JMAP fake, CI on Node 20/22/24
- Health check looks up published DNS (A/AAAA/PTR) at public resolvers, so it gives correct results when running on the mail server itself
- README: works with the free Community Edition, no Enterprise features used
- Documentation: remote connector setup for Claude (OAuth client, reverse proxy examples), security policy

## 0.3.0

- Remote connector: Streamable HTTP server with Stalwart as OAuth authorization server, optional direct TLS

## 0.2.0

- `server_health`, `mail_overview`
- Opt-in changing tools with two-step confirmation: domains, mailboxes, passwords, aliases, forwarding addresses

## 0.1.0

- Read-only tools: domains, accounts, addresses, DKIM, DNS records and live DNS check, queue, blocked IPs, mailing lists
