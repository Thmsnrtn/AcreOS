import { escapeHtml } from "../services/seo/serverHead";

/**
 * A small page served to someone with no account: a tenant after paying rent,
 * a borrower picking an amount. No script, nothing loaded from anywhere.
 * `title` is escaped here; `body` is HTML the caller has already escaped.
 */
export function plainPage(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; background:#fafafa; color:#18181b; margin:0; padding:0 16px; }
  main { max-width:480px; margin:80px auto; background:#fff; border-radius:12px; padding:40px 32px; box-shadow:0 1px 3px rgba(0,0,0,0.05); text-align:center; }
  h1 { margin:0 0 12px; font-size:22px; }
  h2 { margin:0; font-size:16px; }
  p { margin:0; color:#52525b; line-height:1.6; }
  form { margin:24px 0; }
  button { width:100%; min-height:48px; margin-top:8px; border:0; border-radius:8px; background:#18181b; color:#fff; font:inherit; font-weight:600; cursor:pointer; }
  button:focus-visible { outline:3px solid #52525b; outline-offset:2px; }
</style>
</head><body>
<main>
  <h1>${escapeHtml(title)}</h1>
  ${body}
</main>
</body></html>`;
}
