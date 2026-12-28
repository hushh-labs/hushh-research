import { createContext, useContext } from "react";

import type { MailRow } from "@/lib/agent/mail-rows";

export type MailRows = { rows: ReadonlyMap<number, MailRow>; open: (number: number) => void };
export const MailRowsContext = createContext<MailRows | null>(null);
/** The email whose row this is, so the answer's own reply link is not a second Reply. */
export const MailRowNumberContext = createContext<number | null>(null);
export const useMailRows = () => useContext(MailRowsContext);
