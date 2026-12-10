# stalwart-admin-mcp

An [MCP](https://modelcontextprotocol.io) server for administering a [Stalwart](https://stalw.art) mail server **v1.x** from Claude and other MCP clients.

It talks to Stalwart's JMAP management API (`urn:stalwart:jmap`, `x:*` objects) – the same API the official WebUI and `stalwart-cli` use – with a scoped API key.

> Status: early (0.1). Read-only tools only. Tested against Stalwart 1.2.4.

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

All tools are annotated `readOnlyHint: true`.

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

## Security notes

- Requests only go to `STALWART_URL` (the URL advertised in the JMAP session is ignored on purpose).
- Tool output (mail queue entries, account descriptions) is data written by third parties. Treat it as untrusted input to the model.
- Give the key the smallest permission set that works and an expiry date.

## Development

```sh
npm test                 # unit tests
npm run typecheck
STALWART_URL=https://mail.example.com STALWART_TOKEN_FILE=~/.config/stalwart-token \
  SMOKE_DOMAIN=example.com npx tsx scripts/smoke.ts   # calls every tool against a real server
```

## Roadmap

- Write tools behind an explicit opt-in (create account alias, add domain, …)
- Streamable HTTP transport with OAuth, for use as a remote connector (claude.ai, Claude Desktop/Cowork)

## License

Apache-2.0
