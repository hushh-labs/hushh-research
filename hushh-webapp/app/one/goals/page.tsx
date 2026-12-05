import { notFound } from "next/navigation";
import { Suspense } from "react";
import { GoalsWorkspace } from "@/components/goals/goals-workspace";
import { areGoalsAvailable } from "@/lib/goals/availability";

export default function GoalsPage() {
  if (!areGoalsAvailable()) notFound();
  return <Suspense fallback={null}><GoalsWorkspace /></Suspense>;
}
