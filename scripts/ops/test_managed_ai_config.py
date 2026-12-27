# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Offline checks of the managed profile consumed by production deploys."""

import json
import subprocess
import sys
import unittest
from pathlib import Path

COMPILER = Path(__file__).with_name("managed_ai_config.py")


def compile_production(output_format: str) -> str:
    return subprocess.check_output(
        [
            sys.executable,
            "-B",
            str(COMPILER),
            "--environment",
            "production",
            "--format",
            output_format,
        ],
        text=True,
        timeout=10,
    ).strip()


class ManagedAIConfigTests(unittest.TestCase):
    def test_dark_and_live_production_share_global_helium(self) -> None:
        profile = json.loads(compile_production("json"))
        self.assertEqual(profile["text_locations"], ["global"])
        self.assertEqual(profile["embedding_model"], "gemini-embedding-001")
        fields = dict(
            item.split("=", 1) for item in compile_production("substitutions").split("##")
        )
        self.assertEqual(fields["_GENAI_PROJECT_ID"], "hushh-pda")
        self.assertEqual(fields["_HUSSH_GEMINI_TEXT_MODEL"], "gemini-helium")
        self.assertEqual(fields["_VERTEX_LIVE_MODEL_ID"], "gemini-3.8-live")
        self.assertEqual(fields["_VERTEX_LIVE_LOCATION"], "us-central1")
        self.assertEqual(fields["_MANAGED_AI_CONFIG_HASH"], compile_production("hash"))


if __name__ == "__main__":
    unittest.main()
