# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Disposable scale stress-test harness and stubbed streaming responder.

All entrypoints enforce the fail-closed safety fence in ``safety_fence.py`` so
that Production, UAT, and Dev environments can never be targeted.
"""
