# Changelog

## 1.4.0 – 2026-12-26

- Ready for npm and the MCP Registry: package `stalwart-admin-mcp` runs with `npx -y stalwart-admin-mcp` (stdio); `mcpName`, repository, homepage, issue tracker and keywords in `package.json`; the package contains only `dist`, README, LICENSE and CHANGELOG and is built on `npm pack`/`npm publish`
- `server.json` for the official MCP Registry (npm package, stdio, `STALWART_URL` and `STALWART_TOKEN_FILE` required, `STALWART_ENABLE_WRITE` optional) and `glama.json`
- README: one-line summary, CI and license badges, three-step quick start with npx, "Why this one?"
- Test that package.json, server.json and the reported server version agree

## 1.3.2 – 2026-12-21

- Every tool declares all four tool hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), classified per tool, and an input schema (empty for tools without parameters); a test checks this for all registered tools
- Tests for `find_address`, `list_blocked_ips`, `list_dkim_keys`, `list_mailing_lists`, `get_dns_records`, `check_dns` and `server_health` (DNS and network checks mocked)
- `zod` 3.25.76 → 4.6.7 (fixes GHSA-mrhx-c7xc-m3w5, memory exhaustion when validating oversized constrained collections). Tool input schemas now carry a pattern for e-mail fields and no longer state `additionalProperties: false`; unknown arguments were and are ignored.
- README: M8ven badge

## 1.3.1 – 2026-12-11

- `set_mailbox_quota`: corrected description – mail for a full mailbox is not rejected at once but kept in the delivery queue with a temporary error ("mailbox over quota"); the sender gets a bounce only when the queue gives up on it

## 1.3.0 – 2026-12-11

- `list_quota_usage`: storage used against the limit per mailbox, grouped by a threshold (default 80 %)
- `set_mailbox_quota`: set, change or remove a mailbox's storage limit, with a warning when the limit is below the current usage
- `disable_mailbox` / `enable_mailbox`: lock a mailbox (no login; optionally reject incoming mail) via account permissions (general, IMAP, POP3 and ManageSieve sign-in)
- `disable_mailbox` and `delete_mailbox` refuse every account that may have administrator rights: admin role, custom roles, management permissions, or such roles/permissions on one of its groups (before: only the admin role)
- `get_queued_message`, `retry_queued_message`, `cancel_queued_message`; `list_queue` now shows per recipient the status and the last answer of the receiving server
- `list_accounts` shows status (active/locked) and storage (used, limit, percent) instead of the raw `usedDiskQuota`/`quotas` fields
- `server_health`: new check for mailboxes at or above 80 % of their limit; new status `info` for checks that cannot run from the current network (DNS blocklist refusing the resolver; port 25 when a well-known mail server is unreachable on port 25 too) – they no longer turn the overall status to `warn`. If other mail servers are reachable on port 25 but ours is not, that is now a `fail`.
- Storage figures use one unit everywhere: MB = 1,048,576 bytes (`mail_overview` used 1,000,000 bytes for usage before, so its numbers are about 5 % lower now)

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
