// Credentials the full harness never shows the model. Every result of the four
// tools passes through redact() before the cap, so a password in a URL or in a
// setting named like one reaches neither the model API nor the report. RBAC
// can't do this: the investigator's view role reads Deployments, pods and
// ConfigMaps whole, and a password set there is just another setting.
//
// What it catches, with the value replaced by [redacted]:
//   - the password in a URL:          redis://cart:[redacted]@redis-primary:6379/0
//   - a setting named like a secret:  DB_PASSWORD=[redacted], "API_TOKEN": "[redacted]"
//     (upper-case names with PASSWORD, PASSWD, SECRET, TOKEN, API_KEY or
//     PRIVATE_KEY in them, and the plain keys password, secret, token, api_key)
//   - the same in kubectl describe's ConfigMap layout, where the value sits
//     on the lines after "KEY:" and "----"
// It keeps the rest of the line after a URL password, so a wrong host or port
// stays visible. After a key it replaces the value up to the next quote, comma
// or brace, which can take the rest of the line ("password=x user=bob").
//
// What it misses: keys not in the list (DB_PASS), lower-case keys with a prefix
// (db_password=), values that start with a quote, --password=x flags,
// "Password: x" in prose, a value cut short at a comma (only the part before it
// is replaced), and the name/value layout of kubectl get -o yaml|json, where the
// key and the value sit on different lines ("- name: DB_PASSWORD" then "value: x").
// The four tools never print that layout; the passthrough can.
// Pure, so it's unit-tested without a cluster.

export const REDACTED = "[redacted]";

const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'<>]*:)([^\s@/"'<>]+)@/gi;
const KEY = String.raw`(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY)[A-Z0-9_]*|password|passwd|secret|token|api_key|apikey)`;
const KEY_VALUE = new RegExp(String.raw`(^|[^A-Za-z0-9_.-])(${KEY})("?[ \t]*[:=][ \t]*"?)([^\s"',}][^\n"',}]*)`, "gm");
const DESCRIBE_KEY = new RegExp(String.raw`^\s*${KEY}:\s*$`);

export function redact(text: string): string {
  const lines = text.replace(URL_PASSWORD, `$1${REDACTED}@`).replace(KEY_VALUE, `$1$2$3${REDACTED}`).split("\n");
  // kubectl describe configmap: "KEY:", then "----", then the value up to a blank line.
  for (let i = 0; i + 2 < lines.length; i++) {
    if (!DESCRIBE_KEY.test(lines[i]!) || !/^-+$/.test(lines[i + 1]!.trim())) continue;
    for (let j = i + 2; j < lines.length && lines[j]!.trim() !== ""; j++) lines[j] = REDACTED;
  }
  return lines.join("\n");
}
