"use client";

import { useEffect } from "react";

import { useAuth } from "@/hooks/use-auth";

import { registerReceiptSyncAuth } from "./receipt-device-sync";

/**
 * Receipts are shelved, so unlocking the vault or opening Mail reads none. This only gives a receipt question
 * asked in chat the owner's ID token; sign-out and an owner change take it back.
 */
export function ReceiptDeviceSyncBridge(): null {
  const { user, userId } = useAuth();
  useEffect(() => (userId && user
    ? registerReceiptSyncAuth(userId, () => user.getIdToken?.() ?? Promise.resolve(""))
    : undefined), [userId, user]);
  return null;
}
