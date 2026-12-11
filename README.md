# stalwart-admin-mcp

An [MCP](https://modelcontextprotocol.io) server for administering a [Stalwart](https://stalw.art) mail server **v1.x** from Claude and other MCP clients.

It talks to Stalwart's JMAP management API (`urn:stalwart:jmap`, `x:*` objects) – the same API the official WebUI and `stalwart-cli` use – with a scoped API key.

> Status: early (0.2). Read-only tools by default; changing tools are opt-in and always two-step (preview → confirm). Tested against Stalwart 1.2.4.

## Tools

| Tool | What it does |
|---|---|
| `list_domains` | Domains with certificate, DKIM and DNS management mode |
| `list_accounts` | Accounts with primary address and aliases, optionally per domain |
| `find_address` | Which account receives a given address (primary or alias) |
| `list_dkim_keys` | DKIM selectors, algorithms and rotation stage (never private keys) |
| `get_dns_records` | DNS records Stalwart expects for a domain (TLSA/CAA optional) |
| `check_dns` | Resolves those records in public DNS and reports ok / missing / different |
| `list_queue` | Outbound delivery queue |
| `list_blocked_ips` | Blocked IPs / networks |
| `list_mailing_lists` | Mailing lists |

| `server_health` | External health check: PTR, TLS certificate expiry, ports, DNS blocklists, queue size – overall ok/warn/fail |
| `mail_overview` | Dashboard statistics: per-domain mailboxes/aliases/forwards/storage, totals, largest mailboxes |

These tools are annotated `readOnlyHint: true`.

### Changing tools (opt-in: `STALWART_ENABLE_WRITE=1`)

| Tool | What it does |
|---|---|
| `create_domain` | Add a domain (DKIM generated automatically); returns the DNS records to set; optional postmaster routing |
| `create_mailbox` | Create a mailbox; returns a random initial password **once** |
| `reset_mailbox_password` | New random password, returned once |
| `add_alias` / `remove_alias` | Extra addresses delivering into a mailbox |
| `create_forward` / `update_forward` / `delete_forward` | Addresses without mailbox that forward to internal or external recipients (Stalwart mailing lists) |
| `delete_mailbox` | Delete a mailbox and its mail (refuses admin accounts) |

Every changing tool works in **two steps**: called without `confirmToken` it only validates and returns a preview plus a token; the same call with identical arguments and that token executes it. Tokens are HMAC-bound to tool and arguments and expire after 10 minutes, so a model cannot silently change what was previewed. Deleting domains is deliberately not offered.

Note: forwarding addresses keep the original envelope sender (no SRS), so forwards to strict receivers may show SPF failures; DKIM of the original sender usually still passes.

## Setup

1. **Create an API key** in the Stalwart WebUI: *Account → Credentials → API Keys → Create*.
   - Permissions: **Replace all permissions** and select only what the tools need:
     `Sign in to the server`, and *Get* + *Query* for Accounts, Domains, Signatures (DKIM), Messages + Queues (queue), Addresses (blocked IPs), Mailing lists.
   - Set an **expiration date**. Never use an `Inherit` key of an admin account.
   - The secret (`API_…`) is shown once – store it in a file readable only by you (`chmod 600`).

2. **Build**

   ```sh
   npm ci && npm run build
   ```

3. **Register with Claude Code**

   ```sh
   claude mcp add stalwart \
     --env STALWART_URL=https://mail.example.com \
     --env STALWART_TOKEN_FILE=$HOME/.config/stalwart-token \
     -- node /path/to/stalwart-admin-mcp/dist/index.js
   ```

   Or in any MCP client config (`claude_desktop_config.json` etc.):

   ```json
   {
     "mcpServers": {
       "stalwart": {
         "command": "node",
         "args": ["/path/to/stalwart-admin-mcp/dist/index.js"],
         "env": {
           "STALWART_URL": "https://mail.example.com",
           "STALWART_TOKEN_FILE": "/Users/me/.config/stalwart-token"
         }
       }
     }
   }
   ```

### Configuration

| Variable | Meaning |
|---|---|
| `STALWART_URL` | Base URL of the server, `https://…` (required) |
| `STALWART_TOKEN_FILE` | Path to a file containing the API key (preferred) |
| `STALWART_TOKEN` | The API key itself (alternative) |
| `STALWART_ENABLE_WRITE` | `1` registers the changing tools (key needs write permissions) |
| `STALWART_CONFIRM_SECRET` | Secret for confirmation tokens (default: random per process) |
| `STALWART_HEALTH_NAMES` | Extra host names to check in `server_health`, comma-separated (e.g. a client-facing `mail.` name) |

## Remote connector (Streamable HTTP + OAuth)

`dist/http.js` serves the same tools over Streamable HTTP for use as a custom connector in Claude (claude.ai, Desktop, Cowork). **Stalwart itself is the OAuth authorization server**: the connector signs in at Stalwart (authorization code + PKCE), and every request runs with that user's token – no API key is stored on the MCP host.

1. Register an OAuth client in Stalwart (as admin), e.g. with `stalwart-cli`:
   ```json
   {"clientId": "claude-mail-mcp",
    "redirectUris": {"https://claude.ai/api/mcp/auth_callback": true, "https://claude.com/api/mcp/auth_callback": true},
    "grantTypes": {"authorizationCode": true, "refreshToken": true},
    "scopes": {"full": true}}
   ```
   (Stalwart's dynamic client registration only accepts loopback / private-scheme redirect URIs, so a pre-registered client is needed. Administration requires the `full` scope.)
2. Run the server with direct TLS or behind a TLS reverse proxy:

   | Variable | Meaning |
   |---|---|
   | `STALWART_URL` | Stalwart base URL (also the OAuth issuer) |
   | `MCP_PUBLIC_URL` | Public URL of the MCP endpoint, e.g. `https://mcp.example.com/mcp` |
   | `STALWART_CONFIRM_SECRET` | Required (stateless requests share it) |
   | `MCP_ALLOWED_USERS` | Optional comma-separated allow-list of Stalwart user names |
   | `STALWART_ENABLE_WRITE`, `STALWART_HEALTH_NAMES`, `PORT`, `HOST` | as above; default `127.0.0.1:8787` |
   | `TLS_CERT_FILE`, `TLS_KEY_FILE` | Serve HTTPS directly (no proxy needed, e.g. on the mail server next to Stalwart on port 8443); `SIGHUP` reloads the certificate after renewal |
   | `TRUST_PROXY` | `1` when running behind a reverse proxy on loopback |

   The server publishes `/.well-known/oauth-protected-resource/<path>` pointing to Stalwart, answers unauthenticated requests with `401` + `WWW-Authenticate`, validates tokens by requesting the JMAP session from Stalwart (cached 60 s) and only accepts tokens with management access.
3. In Claude: *Settings → Connectors → Add custom connector*, URL `https://mcp.example.com/mcp`, under *Advanced settings* enter the client ID (`claude-mail-mcp`, no secret).

## Security notes

- Requests only go to `STALWART_URL` (the URL advertised in the JMAP session is ignored on purpose).
- Tool output (mail queue entries, account descriptions) is data written by third parties. Treat it as untrusted input to the model.
- Give the key the smallest permission set that works and an expiry date.

## Development

```sh
npm test                 # unit tests
npm run typecheck
STALWART_URL=https://mail.example.com STALWART_TOKEN_FILE=~/.config/stalwart-token \
  SMOKE_DOMAIN=example.com npx tsx scripts/smoke.ts   # calls every read-only tool against a real server
SMOKE_DOMAIN=mcp-selftest.example.com npx tsx scripts/write-smoke.ts   # end-to-end test of the changing tools on a throwaway domain (write key)
```

## Roadmap

- Unblock IPs, mailbox forwarding via Sieve

## License

Apache-2.0
