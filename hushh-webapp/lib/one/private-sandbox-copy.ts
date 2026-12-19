/**
 * Owner-facing trust copy for where an agent runs. Each line states only what
 * that placement actually protects.
 *
 * Private Sandbox: isolated per person, encrypted at rest, access-controlled
 * and audited, but Hussh operates it and can technically reach the agent's
 * data there.
 *
 * Bring Your Own Cloud: data and keys live in the owner's account, but on
 * Google Cloud Hussh keeps a standing setup and update grant (the owner can
 * revoke it), so it is not "keys only you hold". On Azure, every change needs
 * the owner's sign-in.
 */
export const PRIVATE_SANDBOX_TRUST_NOTE =
  "Runs in its own isolated container, encrypted at rest, with access controlled and audited. Hussh operates this environment.";

export const OWN_CLOUD_TRUST_NOTE =
  "Data and keys stay in your account. Hussh keeps setup and update access so it can run your agent. You can revoke it any time.";

export const AZURE_OWN_CLOUD_NOTE = "On Azure, changes need your sign-in.";

/**
 * First-run setup names the Hussh-run home in plain words (UAT-04): a new
 * person has not learned what a sandbox or a pod is, and should not have to.
 * The note keeps the Private Sandbox facts above (its own isolated space,
 * encrypted, every access checked and logged, operated by Hussh) and adds
 * nothing they do not already hold.
 */
export const FIRST_RUN_HOSTED_TITLE = "Hussh Cloud";

export const FIRST_RUN_HOSTED_NOTE =
  "Nothing to set up. Agent One gets its own private space. It is encrypted, and every access is checked and logged. Hussh runs it for you.";

export const FIRST_RUN_HOSTED_ACTION = "Use Hussh Cloud";

export const FIRST_RUN_HOSTED_READY = "Hussh Cloud · Built-in AI ready";
