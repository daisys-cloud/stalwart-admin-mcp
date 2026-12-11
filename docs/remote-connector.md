# Remote connector for Claude (claude.ai, Desktop, Cowork)

`dist/http.js` serves the tools over Streamable HTTP so they can be added as a **custom connector** in Claude. Stalwart is the OAuth authorization server: the connector signs in at Stalwart and every request runs with the signed-in user's token. No API key is stored on the MCP host.

Getting this to work with Stalwart 1.x has three non-obvious requirements. All three are covered below.

1. **The connector must be reachable under Stalwart's own host name**, e.g. `https://mail.example.com/mcp`. Stalwart only issues tokens for resources on its own URL; a separate host such as `mcp.example.com` is rejected with `invalid_target` ("The requested resource is not served by this server").
2. **Claude must be registered in Stalwart as an OAuth client with the `full` scope.** Claude identifies itself with a Client ID Metadata Document (`https://claude.ai/oauth/mcp-oauth-client-metadata`). Stalwart never grants admin scopes to clients known only through such a document, and its dynamic client registration only accepts loopback redirect URIs.
3. **Port 443.** Claude does not connect to non-standard ports such as 8443.

Since Stalwart already listens on 443, you need a reverse proxy in front of it that sends `/mcp` to this server and everything else to Stalwart.

## 1. Register Claude as OAuth client

As administrator, create an OAuth client (WebUI *Settings → OAuth clients*, or `stalwart-cli create OAuthClient --json '…'`):

```json
{
  "clientId": "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "description": "Claude connector for stalwart-admin-mcp",
  "redirectUris": { "https://claude.ai/api/mcp/auth_callback": true },
  "grantTypes": { "authorizationCode": true, "refreshToken": true },
  "scopes": { "full": true }
}
```

A registered client takes precedence over the metadata document, so *Client ID Metadata Documents* can stay **disabled** in the OIDC provider settings – that keeps arbitrary third-party apps from starting sign-ins at your server.

If your Claude client lets you enter your own OAuth client ID instead, you can register any `clientId` (e.g. `claude-mail-mcp`) with the same redirect URI and scope and enter that ID in the connector's advanced settings.

## 2. Run the MCP server

On the mail server (or any host the proxy can reach), e.g. as a systemd service running as an unprivileged user:

```ini
# /etc/stalwart-admin-mcp/env  (chmod 640)
STALWART_URL=https://mail.example.com
MCP_PUBLIC_URL=https://mail.example.com/mcp
STALWART_CONFIRM_SECRET=<long random string, e.g. openssl rand -hex 32>
MCP_ALLOWED_USERS=admin@example.com
STALWART_ENABLE_WRITE=1
HOST=127.0.0.1
PORT=8787
TRUST_PROXY=1
```

```ini
# /etc/systemd/system/stalwart-admin-mcp.service
[Unit]
Description=stalwart-admin-mcp (remote connector)
After=network-online.target

[Service]
User=mailmcp
EnvironmentFile=/etc/stalwart-admin-mcp/env
ExecStart=/usr/bin/node /opt/stalwart-admin-mcp/dist/http.js
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

| Variable | Meaning |
|---|---|
| `STALWART_URL` | Stalwart base URL, also the OAuth issuer |
| `MCP_PUBLIC_URL` | Public URL of the MCP endpoint – must be on the Stalwart host, e.g. `https://mail.example.com/mcp` |
| `STALWART_CONFIRM_SECRET` | Required; signs the confirmation tokens of changing tools |
| `MCP_ALLOWED_USERS` | Optional comma-separated allow-list of Stalwart user names |
| `STALWART_ENABLE_WRITE`, `STALWART_DISABLED_TOOLS`, `STALWART_HEALTH_NAMES` | as in stdio mode |
| `HOST`, `PORT` | Listen address, default `127.0.0.1:8787` |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | Optional: serve HTTPS directly; `SIGHUP` reloads the certificate |
| `TRUST_PROXY` | `1` behind a reverse proxy on loopback |

The server publishes `/.well-known/oauth-protected-resource/mcp` (pointing to Stalwart), answers unauthenticated requests with `401` + `WWW-Authenticate`, validates tokens by requesting the JMAP session from Stalwart (cached 60 s) and only accepts tokens with management access.

## 3. Reverse proxy on port 443

Requirements for any proxy:

- Route `/mcp` and `/.well-known/oauth-protected-resource/mcp` on the Stalwart host name to the MCP server, everything else to Stalwart.
- Pass the **real client IP** to Stalwart (it uses it for rate limits, fail2ban-style blocking and API key IP restrictions). With Stalwart 1.x the reliable way is the PROXY protocol: give Stalwart's HTTPS listener `overrideProxyTrustedNetworks` for the proxy address.
- If Stalwart obtains its certificates via ACME **TLS-ALPN-01**, the proxy must pass connections with ALPN `acme-tls/1` through to Stalwart untouched (or switch Stalwart to another challenge type).

### Example: haproxy (tested with Stalwart 1.2.4)

Stalwart's HTTPS listener moves to loopback with PROXY protocol enabled:

```json
{"name": "https-proxied", "protocol": "http", "implicitTls": true, "useTls": true,
 "bind": {"127.0.0.1:10443": true}, "overrideProxyTrustedNetworks": {"127.0.0.1/32": true}}
```

(and the original `[::]:443` listener is removed or moved elsewhere; restart Stalwart after changing binds.)

haproxy terminates TLS only for the Stalwart host name and passes everything else through. It needs its own certificate for that name, e.g. from certbot (`certbot certonly --standalone -d mail.example.com`, deploy hook concatenating `fullchain.pem` + `privkey.pem` into one file and reloading haproxy):

```haproxy
defaults
    log global
    timeout connect 5s
    timeout client 1h
    timeout server 1h
    timeout tunnel 1h

frontend tls_in
    mode tcp
    bind :::443 v4v6
    tcp-request inspect-delay 5s
    tcp-request content accept if { req_ssl_hello_type 1 }
    use_backend stalwart_tcp if { req.ssl_alpn acme-tls/1 }
    use_backend mail_loop if { req_ssl_sni -i mail.example.com }
    default_backend stalwart_tcp

backend stalwart_tcp
    mode tcp
    server stalwart 127.0.0.1:10443 send-proxy-v2

backend mail_loop
    mode tcp
    server loop abns@mail-https send-proxy-v2

frontend mail_https
    mode http
    bind abns@mail-https accept-proxy ssl crt /etc/haproxy/certs/mail.example.com.pem alpn h2,http/1.1
    option forwardfor
    use_backend mcp if { path /mcp } || { path_beg /mcp/ } || { path_beg /.well-known/oauth-protected-resource/mcp }
    default_backend stalwart_http

backend mcp
    mode http
    server mcp 127.0.0.1:8787

backend stalwart_http
    mode http
    server stalwart 127.0.0.1:10443 ssl verify none sni str(mail.example.com) send-proxy-v2
```

Check before connecting Claude:

```sh
curl -s https://mail.example.com/.well-known/oauth-protected-resource/mcp   # resource = https://mail.example.com/mcp
curl -si -X POST https://mail.example.com/mcp -H 'content-type: application/json' -d '{}' | head -3   # 401 + WWW-Authenticate
```

## 4. Add the connector in Claude

*Settings → Connectors → Add custom connector*, URL `https://mail.example.com/mcp`, OAuth client: Claude's default (CIMD). Sign in at the Stalwart page with an administrator account and approve the access.

## Troubleshooting

| Message | Cause |
|---|---|
| "server not reachable" | Not on port 443, or DNS/firewall |
| Stalwart page: "Client metadata documents are disabled" | Claude is not registered as OAuth client (step 1) |
| "The authorization service rejected the request" | `invalid_scope` (client registered without `full`) or `invalid_target` (`MCP_PUBLIC_URL` not on the Stalwart host) |
| 401 after successful sign-in | User not in `MCP_ALLOWED_USERS`, or the account has no management access |

To see what Stalwart rejects, call its client check directly with the parameters Claude sends:

```sh
curl -s "https://mail.example.com/api/auth/client?response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fmcp-oauth-client-metadata&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=x&scope=openid+offline_access+urn%3Astalwart%3Aoauth%3Ascope%3Afull&resource=https%3A%2F%2Fmail.example.com%2Fmcp"
```
