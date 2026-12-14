/**
 * An email as a person reads it: line endings and stray spaces tidied, and the blank runs a
 * converted page leaves behind collapsed. Nothing the sender wrote is removed, and links keep their
 * full address here; `emailTextParts` turns each one into a short readable link when it is shown.
 */
export function readableEmailText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
