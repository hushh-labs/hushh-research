#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR/../.." rev-parse --show-toplevel)"
CONSENT_DIR="$REPO_ROOT/consent-protocol"
DB_SCHEMA="$CONSENT_DIR/db/offline_schema.sql"
# The template is committed (.env.*.example is the only .env.* pattern the
# consent-protocol .gitignore allows). The target is a dedicated, gitignored
# file so offline mode never edits the .env.local overlay other tools share.
ENV_TEMPLATE="$CONSENT_DIR/.env.offline.example"
ENV_TARGET="$CONSENT_DIR/.env.offline"

die() {
  echo "Error: $*" >&2
  exit 1
}

# ── Pre-flight checks ────────────────────────────────────────────────────────

if [ ! -f "$DB_SCHEMA" ]; then
  die "Offline schema not found: $DB_SCHEMA"
fi

if [ ! -f "$ENV_TEMPLATE" ]; then
  die "Offline env template not found: $ENV_TEMPLATE"
fi

# ── Initialize SQLite database ───────────────────────────────────────────────

echo "==> Initializing offline SQLite database..."
mkdir -p "$CONSENT_DIR/tmp"

sqlite3 "$CONSENT_DIR/tmp/hushh-offline.db" < "$DB_SCHEMA"
echo "    Schema applied to $CONSENT_DIR/tmp/hushh-offline.db"

# Verify tables
TABLE_COUNT=$(sqlite3 "$CONSENT_DIR/tmp/hushh-offline.db" "SELECT count(*) FROM sqlite_master WHERE type='table';")
echo "    Tables created: $TABLE_COUNT"

# ── Create env file with generated local keys ───────────────────────────────

if [ -f "$ENV_TARGET" ]; then
  echo "==> Env file already exists: $ENV_TARGET"
  echo "    Keeping it. Delete it and rerun to regenerate."
else
  echo "==> Creating offline env file from template..."
  # Fill the keys the template leaves empty with fresh random values. They are
  # local-only development keys, written to a gitignored file and never printed.
  (umask 077 && python3 - "$ENV_TEMPLATE" "$ENV_TARGET" <<'PY'
import secrets
import sys

template_path, target_path = sys.argv[1], sys.argv[2]
generated = {
    "APP_SIGNING_KEY": lambda: secrets.token_hex(32),
    "VAULT_DATA_KEY": lambda: secrets.token_hex(32),
    "REVIEWER_VAULT_PASSPHRASE": lambda: secrets.token_urlsafe(24),
}
lines = []
with open(template_path, encoding="utf-8") as handle:
    for line in handle:
        key, sep, value = line.rstrip("\n").partition("=")
        if sep and key in generated and not value.strip():
            line = f"{key}={generated[key]()}\n"
        lines.append(line)
with open(target_path, "w", encoding="utf-8") as handle:
    handle.writelines(lines)
PY
  )
  echo "    Created $ENV_TARGET (local keys generated)"
fi

# ── Verify Python dependencies ───────────────────────────────────────────────

if command -v python3 &>/dev/null; then
  if ! python3 -c "import sqlite3" 2>/dev/null; then
    echo "WARNING: sqlite3 Python module not available."
    echo "    Python 3 shipped with sqlite3; check your Python installation."
  fi
fi

# ── Summary ──────────────────────────────────────────────────────────────────

echo ""
echo "============================================================"
echo "  Hussh Offline Mode Ready"
echo "============================================================"
echo ""
echo "  Database:   $CONSENT_DIR/tmp/hushh-offline.db"
echo "  Env file:   $ENV_TARGET"
echo "  Schema:     $DB_SCHEMA"
echo ""
echo "  To start the backend:"
echo "    $REPO_ROOT/bin/hushh backend --mode offline"
echo ""
echo "  Reviewer login (bypasses Firebase):"
echo "    POST /api/app-config/review-mode/session?local=1"
echo "    body: {\"smoke_passphrase\": \"<REVIEWER_VAULT_PASSPHRASE from $ENV_TARGET>\"}"
echo ""
echo "  The frontend has no offline mode yet; see consent-protocol/OFFLINE_MODE.md."
echo ""
echo "============================================================"
