import { dirname, join } from "path";
import { fileURLToPath } from "url";
import nextConfig from "eslint-config-next/core-web-vitals";
import tseslint from "typescript-eslint";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const GENERAL_RESTRICTED_SYNTAX = [
  {
    selector: "CallExpression[callee.name='fetch']",
    message:
      "Direct fetch() is banned in components. Use ApiService or VaultService instead. Native platforms (iOS/Android) have no Next.js server.",
  },
  {
    selector:
      "CallExpression[callee.object.name='localStorage'][callee.property.name='getItem'][arguments.0.value='vault_key']",
    message:
      "BYOK VIOLATION: Reading vault_key from localStorage is insecure. Use useVault().getVaultKey() instead.",
  },
  {
    selector:
      "CallExpression[callee.object.name='sessionStorage'][callee.property.name='getItem'][arguments.0.value='vault_key']",
    message:
      "BYOK VIOLATION: Reading vault_key from sessionStorage is insecure. Use useVault().getVaultKey() instead.",
  },
  {
    selector:
      "CallExpression[callee.object.name='localStorage'][callee.property.name='setItem'][arguments.0.value='vault_key']",
    message:
      "BYOK VIOLATION: Storing vault_key in localStorage is insecure. Use VaultContext.unlockVault() instead.",
  },
  {
    selector:
      "CallExpression[callee.object.name='sessionStorage'][callee.property.name='setItem'][arguments.0.value='vault_key']",
    message:
      "BYOK VIOLATION: Storing vault_key in sessionStorage is insecure. Use VaultContext.unlockVault() instead.",
  },
];

const PUPPY_CONNECT_SYNTAX = {
  selector: "Literal[value=/\\/hussh-one connect/], TemplateElement[value.raw=/\\/hussh-one connect/], JSXText[value=/\\/hussh-one connect/]",
  message:
    "Use puppyConnectCommand() from lib/services/puppy-one-service. A bare /hussh-one connect pairs the Mac with UAT, so the command must name this app's lane.",
};

export default [
  {
    ignores: [
      ".next/**",
      ".next/**/*",
      ".next-prod/**",
      ".next-prod/**/*",
      ".next-native-uat/**",
      ".next-native-uat/**/*",
      // Every other NEXT_DIST_DIR output (per-port dev servers, the Android
      // export, CI check builds) is generated code too.
      ".next-*/**",
      ".next-*/**/*",
      "out/**",
      "desktop/out/**",
      "desktop/dist/**",
      "node_modules/**",
      "node_modules*/**",
      "dist/**",
      "build/**",
      // Pinned upstream runtime assets are verified by
      // scripts/voice/verify-local-runtime-assets.mjs; they are not app
      // source and must retain their upstream bytes unchanged.
      "public/vendor/**",
      "android/**",
      "ios/**",
      "*.config.js",
      "*.config.mjs",
      "**/*.config.js",
      "**/*.config.mjs",
      "scripts/**/*.cjs",
      "**/*.cjs",
    ],
  },
  ...nextConfig,
  // TypeScript rules -- must reference the plugin from the same object
  {
    files: ["**/*.ts", "**/*.tsx"],
    plugins: {
      "@typescript-eslint": tseslint.plugin,
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/ban-ts-comment": "warn",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/triple-slash-reference": "off", // Next.js uses triple-slash references
    },
  },
  // General rules
  {
    rules: {
      "react/no-unescaped-entities": "off",
      "react-hooks/exhaustive-deps": "warn",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/purity": "off",
      "react-hooks/incompatible-library": "off",
      // BYOK rules + storage ban
      "no-restricted-syntax": ["error", ...GENERAL_RESTRICTED_SYNTAX],
      // Ban all sessionStorage/localStorage usage for security
      "no-restricted-globals": [
        "error",
        {
          name: "sessionStorage",
          message:
            "sessionStorage is banned. Use React state/context or Zustand store. No browser storage for sensitive data.",
        },
        {
          name: "localStorage",
          message:
            "localStorage is banned. Use React state/context or Zustand store. No browser storage for sensitive data.",
        },
      ],
    },
  },
  // App source only: tests assert the rendered copy, so they may spell it out.
  {
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
    ignores: ["**/__tests__/**", "**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": ["error", ...GENERAL_RESTRICTED_SYNTAX, PUPPY_CONNECT_SYNTAX],
    },
  },
  // Override for config files
  {
    files: ["*.config.ts", "*.config.js", "*.config.mjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  // Override: registry-owned vendor files (keep parity-safe without local lint edits)
  {
    files: ["components/ui/**/*.tsx"],
    rules: {
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  // Enforce design-system purity: base UI primitives must not import app, services, or app-ui.
  {
    files: ["components/ui/**/*.{ts,tsx}"],
    settings: {
      "import/resolver": {
        typescript: {
          project: join(__dirname, "tsconfig.json"),
        },
      },
    },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@/app",
                "@/app/**",
                "@/lib/services",
                "@/lib/services/**",
                "@/components/app-ui",
                "@/components/app-ui/**",
                "../**/app-ui",
                "../**/app-ui/**",
                "../**/app",
                "../**/app/**",
                "../**/lib/services",
                "../**/lib/services/**",
              ],
              message:
                "Base primitives in components/ui cannot import app routes, services, or app-ui.",
            },
          ],
        },
      ],
      "import/no-restricted-paths": [
        "error",
        {
          basePath: __dirname,
          zones: [
            {
              target: "./components/ui",
              from: "./app",
              message:
                "Base primitives in components/ui cannot import from app/.",
            },
            {
              target: "./components/ui",
              from: "./lib/services",
              message:
                "Base primitives in components/ui cannot import from lib/services/.",
            },
            {
              target: "./components/ui",
              from: "./components/app-ui",
              message:
                "Base primitives in components/ui cannot import from components/app-ui/.",
            },
          ],
        },
      ],
    },
  },
  // @hushh/morphy is the design-system package: it may lean on stock primitives
  // (components/ui, components/icons) and small host contracts, but never on
  // app routes, services, or app-ui composition.
  {
    files: ["packages/morphy/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@/app",
                "@/app/**",
                "@/lib/services",
                "@/lib/services/**",
                "@/components/app-ui",
                "@/components/app-ui/**",
              ],
              message:
                "@hushh/morphy cannot import app routes, services, or app-ui.",
            },
          ],
        },
      ],
    },
  },
  // Override for API routes, services, and plugins (fetch allowed, storage allowed)
  {
    files: [
      "app/api/**/*.ts",
      "**/*.test.ts",
      "**/*.spec.ts",
      "lib/capacitor/plugins/**/*",
      "lib/services/**/*",
      "lib/api/**/*",
      "lib/auth/**/*",
      // Server-only transport to hushh-mail-api; never reachable from a browser
      "lib/mail/**/*",
      // SSE streaming components use fetch() for EventSource polyfill
      "components/finance/debate-stream-view.tsx",
      // Google People API, called from the browser ON PURPOSE. Routing this
      // through our own server is exactly what the module exists to avoid: the
      // server would then see the raw phone number of every contact who is NOT
      // a Hushh user. The token is browser-held and our infrastructure never
      // touches it. Enforced from the other side by
      // consent-protocol/tests/test_contacts_never_reach_the_server.py.
      "lib/contacts/google-people-source.ts",
    ],
    rules: {
      "no-restricted-syntax": "off",
      "no-restricted-globals": "off",
      "@typescript-eslint/no-unsafe-function-type": "off",
    },
  },
  // Override: native UI runner source executes inside the WebView test harness
  // and fetches static test assets/flow manifests from the bundled app shell.
  {
    files: ["scripts/native/native-ui-test-runner-source.js"],
    rules: {
      "no-restricted-syntax": "off",
      "no-restricted-globals": "off",
    },
  },
  // Override: auth/vault contexts + logout/exit (limited fetch ban, storage allowed for cleanup)
  {
    files: [
      "lib/firebase/auth-context.tsx",
      "lib/vault/vault-context.tsx",
      "app/logout/**/*",
      "components/exit-dialog.tsx",
    ],
    rules: {
      "no-restricted-globals": "off", // These files handle defensive storage cleanup on logout/exit
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='fetch']",
          message:
            "Direct fetch() is banned in components. Use ApiService or VaultService instead.",
        },
      ],
    },
  },
  // Override: Capacitor web plugins need storage access for platform abstraction
  {
    files: ["lib/capacitor/plugins/**/*"],
    rules: {
      "no-restricted-globals": "off",
    },
  },
  // Override: session-storage utility (will be deleted in zero-storage phase)
  {
    files: ["lib/utils/session-storage.ts"],
    rules: {
      "no-restricted-globals": "off",
    },
  },
  // Override: imported Ink & Gold design pack (uses sessionStorage strictly for
  // intro animation state, raw <img> for parity assets, and <a> for static links).
  // Keep no-restricted-syntax (BYOK vault_key / fetch bans) active.
  {
    files: ["components/one-ui/**/*.{js,jsx}"],
    rules: {
      "no-restricted-globals": "off",
      "@next/next/no-img-element": "off",
      "@next/next/no-html-link-for-pages": "off",
    },
  },
  // Override: the desktop app's own process is not a page, so it has no ApiService.
  {
    files: ["desktop/**/*"],
    rules: {
      "no-restricted-syntax": "off",
      "react-hooks/rules-of-hooks": "off",
    },
  },
];
