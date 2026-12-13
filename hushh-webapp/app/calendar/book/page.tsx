import type { Metadata } from "next";
import { CalendarBooker } from "@/components/calendar/calendar-booker";

export const metadata: Metadata = {
  title: "Book a meeting",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};
export default function Booker() { return <CalendarBooker />; }
