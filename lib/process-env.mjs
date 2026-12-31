const credential = /^(?:OCTRA_(?:CLOUD_)?(?:OWNER_TOKEN|PASSWORD|NEW_PASSWORD|VAULT|PRIVATE_KEY|WALLET_KEY|SECRET|PASSPHRASE)|ETHERSCAN_API_KEY)$/i;
const allowedSecretEnv = new Set(['NPM_TOKEN', 'CARGO_REGISTRY_TOKEN', 'RUST_LOG']);
const allowedSecretPattern = /^CARGO_REGISTRIES_[A-Z0-9_]+_TOKEN$/i;

export function childEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !credential.test(name)));
}

export function addSecretEnvironment(target, record) {
  if (!record || record.archived || record.legacy || !['secret', 'env'].includes(record.kind) ||
      !['env-only', 'agent-readable'].includes(record.policy)) throw new Error('exec requires an env-only or agent-readable secret');
  const name = String(record.name).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const entries = record.env ?? { [name]: record.value };
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('invalid secret environment');
  const vars = Object.entries(entries);
  for (const [key, value] of vars) {
    const upper = key.toUpperCase();
    const isAllowed = allowedSecretEnv.has(upper) || allowedSecretPattern.test(key);
    if (!/^[a-z_][a-z0-9_]{0,127}$/i.test(key) || typeof value !== 'string' || value.includes('\0') ||
        (!isAllowed && /^(?:OCTRA_|LD_|DYLD_|NODE_|NPM_CONFIG_|BASH|ZDOTDIR|SHELLOPTS|ZSH|KSH|PERL|PYTHON|RUBY|GEM_|JAVA_|JDK_|_JAVA_|GIT_|SSH_|GPG_|XDG_|COMSPEC|PS[0-9]|LUA_|RUST|CARGO_|OPENSSL_|SSL_CERT|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|[A-Z0-9_]*PATH$|HOME$|ENV$|SHELL$|PWD$|IFS$|CDPATH$|TMPDIR$|__PROTO__$|CONSTRUCTOR$|PROTOTYPE$)/i.test(key))) {
      throw new Error('exec refused a reserved or invalid environment variable');
    }
  }
  for (const [key, value] of vars) target[key] = value;
  return target;
}
