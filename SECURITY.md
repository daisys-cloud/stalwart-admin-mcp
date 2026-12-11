# Security

stalwart-admin-mcp lets an AI assistant administer a mail server. Please treat security issues seriously and report them privately.

## Reporting a vulnerability

Use GitHub's **private vulnerability reporting** (*Security → Report a vulnerability*) on this repository. Please do not open a public issue for security problems. You will get an answer within a few days.

## Design and recommendations

- **Least privilege.** In stdio mode, use a Stalwart API key with only the permissions the enabled tools need and an expiry date. Changing tools are off unless `STALWART_ENABLE_WRITE=1`; single tools can be switched off with `STALWART_DISABLED_TOOLS`.
- **Every change is confirmed.** Changing tools return a preview and an HMAC-bound token (tool + arguments, 10 minutes). The change only runs when the same call is repeated with that token, so the assistant cannot alter what the user approved. Keep `STALWART_CONFIRM_SECRET` secret.
- **Remote mode stores no credentials.** The HTTP server validates each request's OAuth token at Stalwart and runs the request with that user's rights. Restrict who may use it with `MCP_ALLOWED_USERS`.
- **Requests only go to `STALWART_URL`.** The API URL advertised in the JMAP session is ignored, so a manipulated session cannot redirect the token.
- **Tool output is untrusted.** Queue entries, account descriptions and similar fields are written by third parties (senders, users). MCP clients should not follow instructions contained in them.
- Generated passwords are returned once and never logged. The HTTP server logs user name and MCP method only.

## Supported versions

Only the latest release receives fixes.
