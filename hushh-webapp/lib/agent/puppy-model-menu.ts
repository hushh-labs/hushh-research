// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { useSyncExternalStore } from "react";

/** The linked computer's models, as the one model menu lists them. */
export type PuppyModelOffer = {
  models: readonly string[];
  /** The model that answers, known even before the list arrives. */
  selected: string | null;
  /** An answer is running; its model is fixed until it ends. */
  locked: boolean;
  loading: boolean;
  /** One plain sentence about the computer or the list, when it needs one. */
  note: string;
  /** Set when reading the list again can help. */
  retry: (() => void) | null;
};

type State = { open: boolean; offer: PuppyModelOffer | null; picked: string | null };

const CLOSED: State = { open: false, offer: null, picked: null };

/**
 * Joins the model menu in the chat header to the Puppy chat below it. The chat
 * owns the list, the current model and the confirmation; the menu only lists
 * them and reports the pick. Kept outside React state so a list that arrives
 * repaints the menu alone, not the chat workspace.
 */
export function createPuppyModelMenu() {
  let state = CLOSED;
  let source: object | null = null;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  return {
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setOpen: (open: boolean) => { if (state.open !== open) set({ open }); },
    /** Null forgets a pick: it was taken, or the person went back to One. */
    pick: (picked: string | null) => { if (state.picked !== picked) set({ picked }); },
    offer: (from: object, offer: PuppyModelOffer) => { source = from; set({ offer }); },
    /** A chat that leaves takes only its own list with it. */
    withdraw: (from: object) => {
      if (source !== from) return;
      source = null;
      set({ offer: null });
    },
  };
}

export type PuppyModelMenu = ReturnType<typeof createPuppyModelMenu>;

const never = () => () => {};
const closed = () => CLOSED;

export function usePuppyModelMenu(menu: PuppyModelMenu | undefined): State {
  return useSyncExternalStore(menu?.subscribe ?? never, menu?.get ?? closed, closed);
}
