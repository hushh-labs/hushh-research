// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** The same answer the phones' Plaid plugin gives. */
export type BankConnection =
  | { publicToken: string; metadata: Record<string, unknown>; exit?: undefined }
  | {
      exit: true;
      metadata: Record<string, unknown>;
      error?: { code: string; message: string };
    };

export interface DesktopBankBridge {
  /** Opens Plaid in a window of its own. It answers once, also when the person closes it. */
  connect(linkToken: string): Promise<BankConnection>;
}
