// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";

import type { LocalModelsStatus } from "./models";

/** The computer and its models, "loading" at first and "missing" in a build without models. */
export function useLocalModels(): LocalModelsStatus | "loading" | "missing" {
  const [status, setStatus] = useState<LocalModelsStatus | "loading" | "missing">("loading");

  useEffect(() => {
    const models = window.__HUSHH_DESKTOP__?.models;
    if (!models) {
      setStatus("missing");
      return;
    }
    let told = false;
    let open = true;
    const stop = models.onStatus((next) => {
      told = true;
      setStatus(next);
    });
    models.getStatus().then(
      (first) => open && !told && setStatus(first),
      () => open && !told && setStatus("missing"),
    );
    return () => {
      open = false;
      stop();
    };
  }, []);

  return status;
}
