# stalwart-admin-mcp

[![CI](https://github.com/daisys-cloud/stalwart-admin-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/daisys-cloud/stalwart-admin-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/stalwart-admin-mcp.svg)](https://www.npmjs.com/package/stalwart-admin-mcp)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![daisys-cloud/stalwart-admin-mcp MCP server](https://glama.ai/mcp/servers/daisys-cloud/stalwart-admin-mcp/badges/score.svg)](https://glama.ai/mcp/servers/daisys-cloud/stalwart-admin-mcp)
[![M8ven Score](https://m8ven.ai/badge/mcp/daisys-cloud-stalwart-admin-mcp-zqcyz9?v=1a6d5ad87c3640392a3ab1514c5e3da6)](https://m8ven.ai/mcp/daisys-cloud-stalwart-admin-mcp-zqcyz9?s=readme)

Run your self-hosted [Stalwart](https://stalw.art) mail server from Claude: domains, mailboxes, aliases, DNS, queue and health checks – read-only unless you switch on changes.

## Quick start

1. **Create a read-only API key** in the Stalwart WebUI (*Account → Credentials → API Keys*, permissions see [Setup](#setup)) and save it to a file only you can read:

   ```sh
   pbpaste > ~/.config/stalwart-token && chmod 600 ~/.config/stalwart-token   # or paste it with an editor
   ```

2. **Add the server to your MCP client** – for Claude Code:

   ```sh
   claude mcp add stalwart \
     --env STALWART_URL=https://mail.example.com \
     --env STALWART_TOKEN_FILE=$HOME/.config/stalwart-token \
     -- npx -y stalwart-admin-mcp
   ```

3. **Ask**, e.g. *"Is my mail server healthy?"*, *"Which DNS records are missing for example.com?"*, *"Which mailboxes are almost full?"*

Other clients (`claude_desktop_config.json` etc.): command `npx`, args `["-y", "stalwart-admin-mcp"]`, same `env`. Requires Node.js 20 or newer.

## Why this one?

- **Administers the server, not a mailbox.** Domains, accounts, aliases, forwards, DKIM, DNS, delivery queue, blocked IPs, quotas – not reading or sending your own mail.
- **Built for Stalwart 1.x.** It talks to the JMAP management API (`urn:stalwart:jmap`, `x:*` objects) – the same API the official WebUI and `stalwart-cli` use. Tested against **Stalwart 1.2.4**; Stalwart 0.x (the older REST management API) is not supported.
- **Read-only by default.** Changing tools appear only with `STALWART_ENABLE_WRITE=1`, and each one is two-step: a preview first, then a signed confirmation. Every tool declares an input schema and all four MCP tool hints (read-only, destructive, idempotent, open-world).
- **Sign-in through Stalwart.** As a remote connector for claude.ai / Claude Desktop / Cowork it uses Stalwart's own OAuth – no extra user database; locally it runs over stdio with a scoped API key.
- **Free Community Edition only.** Uses only features of Stalwart's Community Edition (AGPL), so no Enterprise license is needed. It works with Enterprise servers too, but does not (yet) use Enterprise-only features such as live metrics, message tracing/delivery history or multi-tenancy – this is why `server_health` checks the server from outside and `mail_overview` counts objects instead of traffic.

> This is an independent community project, not affiliated with or endorsed by Stalwart Labs.

## Tools

| Tool | What it does |
|---|---|
| `list_domains` | Domains with certificate, DKIM and DNS management mode |
| `list_accounts` | Accounts with primary address, aliases, status (active/locked) and storage, optionally per domain |
| `find_address` | Which account receives a given address (primary or alias) |
| `list_dkim_keys` | DKIM selectors, algorithms and rotation stage (never private keys) |
| `get_dns_records` | DNS records Stalwart expects for a domain (TLSA/CAA optional) |
| `check_dns` | Resolves those records in public DNS and reports ok / missing / different |
| `list_queue` | Outbound delivery queue: sender, age, per recipient status and last answer of the receiving server |
| `get_queued_message` | One queued message in detail: attempts, next attempt, expiry per recipient |
| `list_quota_usage` | Storage used against the limit per mailbox: at or above a threshold (default 80 %), without limit, rest |
| `list_blocked_ips` | Blocked IPs / networks |
| `list_mailing_lists` | Mailing lists |
| `get_mailbox_forwarding` | Whether a mailbox forwards its mail (targets, copy kept, spam excluded) |
| `get_out_of_office` | A mailbox's out-of-office reply: on/off, period, text |
| `server_health` | External health check: PTR, TLS certificate expiry, ports, DNS blocklists, queue size, mailboxes ≥ 80 % full – overall ok/warn/fail; checks that cannot run from the current network are reported as `info` and do not change the overall status |
| `mail_overview` | Dashboard statistics: per-domain mailboxes/aliases/forwards/storage, totals, largest mailboxes with limit and percent |

Storage figures are in MB of 1,048,576 bytes throughout.

These tools are annotated `readOnlyHint: true`.

### Changing tools (opt-in: `STALWART_ENABLE_WRITE=1`)

| Tool | What it does |
|---|---|
| `create_domain` | Add a domain (DKIM generated automatically); returns the DNS records to set; optional postmaster routing |
| `create_mailbox` | Create a mailbox; returns a random initial password **once** |
| `reset_mailbox_password` | New random password, returned once |
| `add_alias` / `remove_alias` | Extra addresses delivering into a mailbox |
| `create_forward` / `update_forward` / `delete_forward` | Addresses without mailbox that forward to internal or external recipients (Stalwart mailing lists) |
| `delete_mailbox` | Delete a mailbox and its mail (refuses accounts that may have administrator rights) |
| `unblock_ip` | Remove an IP / network from the block list and reload it |
| `set_mailbox_forwarding` / `remove_mailbox_forwarding` | Forward a mailbox's incoming mail, with or without keeping a copy; spam is not forwarded by default |
| `set_out_of_office` / `disable_out_of_office` | Automatic out-of-office reply, optionally for a period (standard JMAP vacation response, also visible to the user in webmail) |
| `set_mailbox_quota` | Set, change or remove a mailbox's storage limit (MB or GB); the preview shows old → new and the usage in percent of the new limit, and warns if the limit is below the current usage. Mail for a full mailbox is not rejected right away: it waits in the delivery queue with a temporary error and bounces only when the queue gives up on it |
| `disable_mailbox` / `enable_mailbox` | Lock a mailbox (no login on any protocol; optionally also reject incoming mail) and unlock it again; refuses accounts that may have administrator rights |
| `retry_queued_message` / `cancel_queued_message` | Deliver a queued message now, or remove it from the queue |

Every changing tool works in **two steps**: called without `confirmToken` it only validates and returns a preview plus a token; the same call with identical arguments and that token executes it. Tokens are HMAC-bound to tool and arguments and expire after 10 minutes, so a model cannot silently change what was previewed. Deleting domains is deliberately not offered.

Locking uses the account's permissions (Stalwart 1.x has no "disabled" flag): `authenticate`, `authenticateWithAlias` and the IMAP, POP3 and ManageSieve sign-in permissions are added to the disabled permissions, with `rejectIncoming` also `emailReceive`. Other permission settings of the account are kept. Locking and deleting refuse every account that may have administrator rights: the admin role, custom roles, management permissions, or such roles/permissions on one of its groups.

Mailbox forwarding uses Stalwart's per-account mail rules (one rule named *Forwarding (managed by stalwart-admin-mcp)*; other rules of the user are left alone and shown as warnings). Forwarded mail is sent with the mailbox as envelope sender, so SPF passes at the receiver.

Note: forwarding addresses keep the original envelope sender (no SRS), so forwards to strict receivers may show SPF failures; DKIM of the original sender usually still passes.

## Setup

1. **Create an API key** in the Stalwart WebUI: *Account → Credentials → API Keys → Create*.
   - Permissions: **Replace all permissions** and select only what the tools need:
     `Sign in to the server`, and *Get* + *Query* for Accounts, Domains, Signatures (DKIM), Messages + Queues (queue), Addresses (blocked IPs), Mailing lists.
   - Set an **expiration date**. Never use an `Inherit` key of an admin account.
   - The secret (`API_…`) is shown once – store it in a file readable only by you (`chmod 600`).

2. **Register with your MCP client** – via npx as in the [quick start](#quick-start), or in any client config:

   ```json
   {
     "mcpServers": {
       "stalwart": {
         "command": "npx",
         "args": ["-y", "stalwart-admin-mcp"],
         "env": {
           "STALWART_URL": "https://mail.example.com",
           "STALWART_TOKEN_FILE": "/Users/me/.config/stalwart-token"
         }
       }
     }
   }
   ```

   **From source** instead: `npm ci && npm run build`, then use `node /path/to/stalwart-admin-mcp/dist/index.js` as the command.

### Configuration

| Variable | Meaning |
|---|---|
| `STALWART_URL` | Base URL of the server, `https://…` (required) |
| `STALWART_TOKEN_FILE` | Path to a file containing the API key (preferred) |
| `STALWART_TOKEN` | The API key itself (alternative) |
| `STALWART_ENABLE_WRITE` | `1` registers the changing tools (key needs write permissions) |
| `STALWART_CONFIRM_SECRET` | Secret for confirmation tokens (default: random per process) |
| `STALWART_HEALTH_NAMES` | Extra host names to check in `server_health`, comma-separated (e.g. a client-facing `mail.` name) |
| `STALWART_DISABLED_TOOLS` | Tools not to offer, comma-separated, e.g. `delete_mailbox,reset_mailbox_password` |

## Remote connector (claude.ai, Desktop, Cowork)

`dist/http.js` serves the same tools over Streamable HTTP. Stalwart itself is the OAuth authorization server, so no API key is stored on the MCP host and every request runs with the signed-in user's rights.

Stalwart 1.x has a few requirements here (the connector must live under Stalwart's own host name on port 443, and Claude must be registered as OAuth client with the `full` scope). **[docs/remote-connector.md](docs/remote-connector.md)** walks through the setup with a tested haproxy configuration and a troubleshooting table.

## Security

- Requests only go to `STALWART_URL` (the URL advertised in the JMAP session is ignored on purpose).
- Tool output (mail queue entries, account descriptions) is data written by third parties. Treat it as untrusted input to the model.
- Give the key the smallest permission set that works and an expiry date; switch off tools you do not need.

See [SECURITY.md](SECURITY.md) for the design and how to report vulnerabilities.

## Development

```sh
npm test                 # unit tests (changing tools run against an in-memory JMAP fake)
npm run typecheck
STALWART_URL=https://mail.example.com STALWART_TOKEN_FILE=~/.config/stalwart-token \
  SMOKE_DOMAIN=example.com npx tsx scripts/smoke.ts   # calls every read-only tool against a real server
SMOKE_DOMAIN=mcp-selftest.example.com npx tsx scripts/write-smoke.ts   # end-to-end test of the changing tools on a throwaway domain (write key)
```

## Roadmap

- Delivery history per message and failed logins per account (in the free edition only partly available via the server log)
- Received DMARC and TLS reports
- Domain-scoped access for tenant administrators

Contributions welcome – please open an issue first for larger changes.

## License

Apache-2.0
