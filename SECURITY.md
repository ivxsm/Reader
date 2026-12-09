# Security policy

Aura Reader is a client-side app: books, reading positions and highlights are
stored in the browser (IndexedDB / localStorage) and are never uploaded. There is
no backend, no account and no telemetry.

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Use GitHub's
private vulnerability reporting (Security → Report a vulnerability) or contact
the maintainers directly. We aim to respond within a week.

Useful reports include:

- XSS or script execution through a crafted EPUB/PDF file
- Escaping the reader iframe sandbox (`allowScriptedContent` must stay `false`)
- Data leakage across books/library entries
- Service-worker cache poisoning

## Scope notes

- Malicious files are opened in a sandboxed iframe; scripts inside EPUBs are
  intentionally disabled.
- The app makes no network requests except Google Fonts (which can be blocked
  without breaking anything).
