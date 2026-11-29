// P2.3 WP-3 — the production CLI's Cloud Shell environment profile (decision W3-a: a STRICT exact-name allow-list).
// Used ONLY by scripts/inventory-extract.ts. The emulator tools keep checkInventoryEnvironment unchanged.
//
// Returns refusal reasons (empty = acceptable). Names only — values are NEVER echoed. Fail closed:
//   • the platform must be Linux (Cloud Shell); Windows and every other platform are refused;
//   • METADATA_SERVER_DETECTION must be "none";
//   • ALWAYS refused (checked first, with a specific reason): token-like and key-like names; credential-file
//     overrides; proxy variables (any case) and NODE_USE_ENV_PROXY; TLS overrides; NODE_OPTIONS (W3-g); emulator
//     hosts; the application's own variables; R2 / AWS / Cloudflare families (WP-7 chooses the R2 credential
//     channel — never the environment);
//   • allowed: the exact shell/session/Cloud Shell names below; the project variables must EQUAL --project;
//   • ANY other name is refused.
// The Cloud Shell names come from documentation and are UNVERIFIED until a WP-11 capture of variable NAMES only.

import { APPLICATION_ENV_NAMES } from './inventoryGuards'

const ALLOWED_EXACT = new Set([
  // shell / session
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'PWD', 'OLDPWD', 'TERM', 'LANG', 'TZ', 'HOSTNAME', 'SHLVL', '_', 'TMPDIR',
  'COLUMNS', 'LINES', 'EDITOR', 'BROWSER', 'JITI_TSCONFIG_PATHS',
  // Cloud Shell (informational; never read by the extractor)
  'CLOUD_SHELL', 'DEVSHELL_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT', 'CLOUDSDK_CONFIG', 'DEVSHELL_GCLOUD_CONFIG', 'DEVSHELL_CLIENT_PORT',
  // required
  'METADATA_SERVER_DETECTION',
])
const ALLOWED_FAMILIES = [/^LC_[A-Z_]{1,30}$/, /^NVM_[A-Z_]{1,30}$/]
/** Project variables Cloud Shell sets: they must name EXACTLY the target project (a conflict is a refusal). */
const PROJECT_NAMES = new Set(['DEVSHELL_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'])

const ALWAYS_REFUSED: Array<[RegExp, string]> = [
  [/ACCESS_TOKEN|_TOKEN$|^TOKEN$|TOKEN_FILE/i, 'an access token is never read from the environment (fd 3 only)'],
  [/INTEGRITY|HMAC|PSEUDONYM|INVENTORY_KEY/i, 'keys are never read from the environment (hidden prompt only)'],
  [/^(GOOGLE_APPLICATION_CREDENTIALS|CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE|CLOUDSDK_AUTH_ACCESS_TOKEN_FILE)$|CREDENTIAL|SERVICE_ACCOUNT|PRIVATE_KEY/i, 'credential files and credential overrides are refused'],
  [/^(HTTPS?|ALL|NO|FTP|SOCKS5?|GRPC)_PROXY$|^NODE_USE_ENV_PROXY$/i, 'proxy configuration is refused (traffic must go directly to the approved hosts)'],
  [/^(NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|SSLKEYLOGFILE|OPENSSL_CONF)$/i, 'TLS overrides are refused (certificate checks must stay on)'],
  [/^NODE_OPTIONS$/i, 'NODE_OPTIONS is refused (it could preload code or change TLS and proxy behaviour)'],
  [/_EMULATOR_HOST$/i, 'emulator configuration never mixes with production'],
  [/^(R2_|AWS_|CF_|CLOUDFLARE_)/i, 'storage-provider credentials are never read from the environment'],
]

const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/

export function checkCloudShellEnvironment(env: Record<string, string | undefined>, opts: { projectId: string; platform: string }): string[] {
  const reasons: string[] = []
  if (opts.platform !== 'linux') reasons.push(`the production extraction runs only in Cloud Shell (Linux); the ${opts.platform === 'win32' ? 'Windows' : 'current'} platform is refused`)
  if (typeof opts.projectId !== 'string' || !PROJECT.test(opts.projectId)) reasons.push('the target project id is invalid')
  if (env.METADATA_SERVER_DETECTION !== 'none') reasons.push('METADATA_SERVER_DETECTION must be "none"')
  for (const name of Object.keys(env).sort()) {
    if (env[name] === undefined) continue
    const refused = ALWAYS_REFUSED.find(([re]) => re.test(name))
    if (refused) { reasons.push(`${name} is set — ${refused[1]}`); continue }
    if (APPLICATION_ENV_NAMES.includes(name)) { reasons.push(`${name} is set — the application environment must not be loaded`); continue }
    if (!ALLOWED_EXACT.has(name) && !ALLOWED_FAMILIES.some(re => re.test(name))) { reasons.push(`${name} is not on the Cloud Shell environment allow-list`); continue }
    if (PROJECT_NAMES.has(name) && env[name] !== opts.projectId) reasons.push(`${name} names a different project than --project`)
    if (name === 'CLOUD_SHELL' && env[name] !== 'true') reasons.push('CLOUD_SHELL has an unexpected value')
  }
  return reasons
}
