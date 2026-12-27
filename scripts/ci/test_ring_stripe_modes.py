# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Guard the workflow -> packed Cloud Build settings -> runtime mode contract."""

import os
from pathlib import Path
import re
import runpy
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github/workflows"
STRIPE = runpy.run_path(
    str(ROOT / "consent-protocol/hushh_mcp/services/stripe_mode.py")
)


class RingStripeModes(unittest.TestCase):
    def test_explicit_modes_reach_both_production_postures_and_dev(self):
        template = (ROOT / "deploy/backend.cloudbuild.yaml").read_text()
        deploy = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
        for key, name in (
            ("stripe_mode", "STRIPE_MODE"),
            ("connect_mode", "STRIPE_CONNECT_MODE"),
        ):
            self.assertIn(key + "=${_" + name + "}", template)
            self.assertIn(key + ") _" + name + '="${_value}"', deploy)
            self.assertIn(f'append_optional_env "{name}" "${{_{name}}}"', deploy)

        for workflow, env, expected, separator in (
            ("dev-implementation", "dev", "test", "##"),
            ("production", "production", "live", ","),
        ):
            source = (WORKFLOWS / f"deploy-{workflow}.yml").read_text()
            if env == "production":
                self.assertIn('${DRIVE_SUBSTITUTIONS}"', source)
            settings = {}
            for name in ("STRIPE_MODE", "STRIPE_CONNECT_MODE"):
                matches = re.findall(separator + "_" + name + r'=([^#,"\s]+)', source)
                self.assertEqual(matches, [expected])
                settings[name] = matches[0]
            for posture in ("stage_dark", "live") if env == "production" else ("live",):
                with patch.dict(
                    os.environ,
                    dict(settings, ENVIRONMENT=env, HUSHH_TRAFFIC_POSTURE=posture),
                    clear=True,
                ):
                    self.assertEqual(STRIPE["configured_stripe_mode"](), expected)
                    self.assertEqual(STRIPE["configured_connect_mode"](), expected)

    def test_uat_override_and_production_rejections(self):
        uat = (WORKFLOWS / "deploy-uat-implementation.yml").read_text()
        self.assertIn("##_STRIPE_MODE=${STRIPE_UAT_MODE}", uat)
        self.assertIn("##_STRIPE_CONNECT_MODE=${STRIPE_CONNECT_UAT_MODE}", uat)
        self.assertIn("vars.PKM_ANSWER_STRIPE_UAT_MODE", uat)
        env = {
            "ENVIRONMENT": "uat",
            "STRIPE_MODE": "live",
            "STRIPE_CONNECT_MODE": "test",
        }
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(STRIPE["configured_stripe_mode"](), "live")
            self.assertEqual(STRIPE["configured_connect_mode"](), "test")
            os.environ["ENVIRONMENT"] = "production"
            with self.assertRaisesRegex(
                ValueError, "stripe_connect_production_mode_invalid"
            ):
                STRIPE["configured_connect_mode"]()
            os.environ["STRIPE_MODE"] = "test"
            with self.assertRaisesRegex(ValueError, "stripe_production_mode_invalid"):
                STRIPE["configured_stripe_mode"]()


if __name__ == "__main__":
    unittest.main()
