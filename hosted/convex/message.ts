// The code email. Mail apps read no CSS variables and load nothing here: colors are literal copies of the
// @xenonbrowser/design tokens named by their keys (tests/email.test.ts compares them) and the logo travels inside
// the message. `tint` is the accent-subtle token mixed into the surface: Gmail dropped the code's whole style with
// the token's own rgb() form. No links or remote content, so there is nothing to track or rewrite.
export const colors = {
  light: { surface: "#f8fafd", tint: "#e1e9f8", text: "#0f172a", "text-muted": "#51607a" },
  dark: { surface: "#0b1121", tint: "#1b2a40", text: "#f0f6ff", "text-muted": "#8fa2c7" },
};

const intro = "Your Xenon Account code is";
const expiry = "It expires in 10 minutes.";
const unexpected = "If you did not ask for it, ignore this message. The code cannot read your synced data.";
const font = "font-family:system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

// The header is Apple's proposal for finding codes in email and naming the site they are for
// (draft-wells-origin-bound-one-time-codes). Mail apps that do not know it find the code by its sentence.
export function codeMessage(code: string, site: string) {
  const { light, dark } = colors;
  return {
    // No code here: notifications and mail logs can show a subject without the message.
    subject: "Your Xenon Account code",
    headers: {
      "One-Time-Code": `code=${code}; origin=${site}`,
      // Gmail groups messages with one subject and folds away lines it has shown. Resend: a unique ID keeps them apart.
      "X-Entity-Ref-ID": crypto.randomUUID(),
    },
    text: `${intro} ${code}. ${expiry}

${unexpected}`,
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>Your Xenon Account code</title>
<style>
@media (prefers-color-scheme: dark) {
  .surface { background: ${dark.surface} !important; }
  .code { background: ${dark.tint} !important; }
  .text { color: ${dark.text} !important; }
  .muted { color: ${dark["text-muted"]} !important; }
}
</style>
<style>.code { -webkit-user-select: all; user-select: all; }</style>
</head>
<body class="surface" style="margin:0;background:${light.surface}">
<table role="presentation" class="surface" width="100%" cellpadding="0" cellspacing="0" style="background:${light.surface}"><tr><td align="center" style="padding:32px 24px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;text-align:left;${font};font-size:16px;line-height:24px"><tr><td>
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="padding-right:12px"><img src="cid:logo" width="56" height="56" alt="" style="display:block"></td>
<td class="text" style="color:${light.text};${font};font-size:20px;font-weight:600">Xenon Account</td>
</tr></table>
<p class="text" style="margin:32px 0 12px;color:${light.text}">${intro}</p>
<p class="code text" style="margin:0;padding:20px 12px;border-radius:10px;background:${light.tint};color:${light.text};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:40px;line-height:48px;font-weight:600;letter-spacing:6px;text-align:center">${code}</p>
<p class="text" style="margin:12px 0 32px;color:${light.text}">${expiry}</p>
<p class="muted" style="margin:0;color:${light["text-muted"]};font-size:14px;line-height:21px">${unexpected}</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`,
    attachments: [{ filename: "logo.png", content_type: "image/png", content_id: "logo", content: logo }],
  };
}

// sync-icon.svg from @xenonbrowser/design as a 112-pixel, 256-color PNG, shown at half size.
const logo =
  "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";
