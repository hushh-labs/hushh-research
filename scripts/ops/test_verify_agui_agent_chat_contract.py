# SPDX-FileCopyrightText: 2026 Hussh
# SPDX-License-Identifier: Apache-2.0
"""Guard against stale or partially upgraded web protocol packages."""

import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from verify_agui_agent_chat_contract import check_client_pins


class ClientPinTests(unittest.TestCase):
    def test_reviewed_pair_and_manifest_lock_drift(self):
        with TemporaryDirectory() as directory:
            web = Path(directory)
            names = ("@ag-ui/core", "@ag-ui/client")
            dependencies = dict.fromkeys(names, "1.0.4")
            manifest = web / "package.json"
            lock = web / "package-lock.json"
            packages = {f"node_modules/{name}": {"version": "1.0.4"} for name in names}
            packages[""] = {"dependencies": dependencies.copy()}
            manifest.write_text(json.dumps({"dependencies": dependencies}))
            lock.write_text(json.dumps({"packages": packages}))
            self.assertEqual(check_client_pins(web), [])
            dependencies["@ag-ui/client"] = "^1.0.4"
            del packages[""]["dependencies"]["@ag-ui/core"]
            packages["node_modules/@ag-ui/client"]["version"] = "0.0.59"
            manifest.write_text(json.dumps({"dependencies": dependencies}))
            lock.write_text(json.dumps({"packages": packages}))
            failures = check_client_pins(web)
            self.assertEqual(len(failures), 3)
            for source in (
                "@ag-ui/client manifest",
                "@ag-ui/core lock root",
                "@ag-ui/client resolved",
            ):
                self.assertTrue(any(source in message for message in failures), source)


if __name__ == "__main__":
    unittest.main()
