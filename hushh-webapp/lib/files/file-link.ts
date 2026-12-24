import { transientFilesRead } from "./local-error";

/** Files ids are 32 lowercase hex characters on every hosting mode. */
const FILE_ID = /^[0-9a-f]{32}$/;

export type FileLinkProblem = "missing" | "unavailable";

export function isFileLinkId(value: string | null | undefined): value is string {
  return typeof value === "string" && FILE_ID.test(value);
}

/**
 * Decide what a failed link lookup means for the person. A refusal from the
 * library means the file is not there; a dropped or waking read means we do
 * not know yet, so we must not claim the file is gone.
 */
export function classifyFileLinkFailure(error: unknown): FileLinkProblem {
  if (transientFilesRead(error) || !(error instanceof Error)) return "unavailable";
  return /NOT_FOUND|INVALID|:(?:404|422)$/.test(error.message)
    ? "missing"
    : "unavailable";
}

export const FILE_LINK_COPY: Record<
  FileLinkProblem,
  { title: string; detail: string }
> = {
  missing: {
    title: "This file could not be found.",
    detail: "It may have been deleted, or the link is incomplete.",
  },
  unavailable: {
    title: "Couldn't open this file right now.",
    detail: "Your private library did not answer in time. Try again in a moment.",
  },
};
