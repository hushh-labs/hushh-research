/** Everywhere Mail can be, in the order of its tabs. */
export const mailTabs = [
  { value: "overview", label: "Overview" }, { value: "followups", label: "Follow-ups" },
] as const;
export type MailTab = (typeof mailTabs)[number]["value"];
export type MailPlace = MailTab;
export const mailTab = (place: MailPlace): MailTab => place;
export const placeLabel = (place: MailPlace) => mailTabs.find(({ value }) => value === place)!.label;
