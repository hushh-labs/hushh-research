# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The one rule for when a mail monitoring opt-in counts, shared by every reader."""

# An opt-in counts only while it is bound to the mailbox grant it was given for.
# Opt-ins saved before that binding existed, or for a replaced grant, never match.
CURRENT_GRANT_SQL = """
    p.monitoring_enabled AND EXISTS (
      SELECT 1 FROM kai_gmail_connections c
      WHERE c.user_id = p.user_id
        AND c.status = 'connected' AND c.revoked IS FALSE
        AND c.followup_read_generation = p.monitor_mail_generation
        AND encode(sha256(convert_to(c.google_sub, 'UTF8')), 'hex') = p.monitor_subject_sha256
        AND 'https://www.googleapis.com/auth/gmail.readonly'
            = ANY(regexp_split_to_array(c.scope_csv, '[,[:space:]]+'))
    )
"""
