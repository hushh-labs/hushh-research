#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Submit the Main membership check and release this runner without polling."""

import os

from github_team_authority import dispatch_queue_admission


if __name__ == "__main__":
    identifier = dispatch_queue_admission(os.environ)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        output.write(f"run_id={identifier}\n")
    print(f"Submitted Main admission check {identifier}. Verification is still required.")
