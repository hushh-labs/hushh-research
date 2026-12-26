/** What a Calendar account is, read from its own address: "gmail.com" is Gmail, "hushh.ai" is Hushh. Nothing is invented. */
export function calendarAccountKind(email: string | null | undefined): string {
  const domain = String(email ?? "").split("@")[1]?.split(".")[0] ?? "";
  return domain ? domain.charAt(0).toUpperCase() + domain.slice(1) : "Google Calendar";
}
