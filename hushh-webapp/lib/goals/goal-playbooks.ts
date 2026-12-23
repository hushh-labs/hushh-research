import type { Goal, GoalKind, GoalMode, GoalStage, GoalZoneId } from "./goal-model";

export type ClientPlaybookQuestion = {
  slot: string;
  question: string;
  chips: readonly string[];
};

export type ClientGoalZone = {
  id: GoalZoneId;
  label: string;
  shortDescription: string;
  defaultMode: GoalMode;
  keywords: readonly string[];
  questions: readonly ClientPlaybookQuestion[];
  stages: readonly GoalStage[];
};

export const BUYING_GOAL_STAGES: readonly GoalStage[] = [
  {
    name: "Pick the right model",
    timing: "Day 1 to 2",
    steps: [
      {
        title: "Shortlist top 2 models matching your budget and priority",
        owner: "one",
        why: "Narrows noisy specs to clear trade-offs.",
        doneCriteria: "Two variants compared side by side.",
      },
      {
        title: "Confirm preferred variant and storage or size",
        owner: "user",
        why: "Locks exact model before comparing prices.",
        doneCriteria: "Target model chosen.",
      },
    ],
  },
  {
    name: "Compare prices",
    timing: "Day 2 to 4",
    steps: [
      {
        title: "Check official retail price and authorized seller listings",
        owner: "one",
        why: "Establishes a verified price baseline.",
        doneCriteria: "Two verified prices recorded.",
      },
      {
        title: "Check trade-in value or card offers",
        owner: "user",
        why: "Captures easy net savings.",
        doneCriteria: "Net cost estimated.",
      },
    ],
  },
  {
    name: "Watch for deals",
    timing: "Until purchase",
    steps: [
      {
        title: "Track price drops against your budget cap",
        owner: "one",
        why: "Avoids overpaying ahead of sales.",
        doneCriteria: "Deal check active.",
      },
    ],
  },
  {
    name: "Buy and keep records",
    timing: "Purchase day",
    steps: [
      {
        title: "Complete purchase and save receipt and warranty",
        owner: "user",
        why: "Makes returns and warranty claims easy later.",
        doneCriteria: "Receipt saved.",
      },
    ],
  },
];

export const GOAL_ZONES: readonly ClientGoalZone[] = [
  {
    id: "health",
    label: "Health & Fitness",
    shortDescription: "Weight, strength, stamina, sleep, and daily movement.",
    defaultMode: "track",
    keywords: ["weight", "fitness", "gym", "run", "sleep", "health", "diet", "kg", "lb", "workout"],
    questions: [
      {
        slot: "target",
        question: "What health outcome are you aiming for?",
        chips: ["Lose weight steadily", "Build strength", "Run a 5K or 10K", "Improve sleep", "Skip - you decide"],
      },
      {
        slot: "baseline",
        question: "Where are you starting from today?",
        chips: ["Just getting started", "Active 1 to 2 days/week", "Active 3+ days/week", "Skip - you decide"],
      },
      {
        slot: "timeline",
        question: "What timeline feels realistic?",
        chips: ["4 weeks", "3 months", "6 months", "Ongoing habit", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Baseline and setup",
        timing: "Week 1",
        steps: [
          { title: "Record starting baseline and weekly check-in day", owner: "user" },
          { title: "Block weekly workout windows on your calendar", owner: "one" },
        ],
      },
      {
        name: "Build steady rhythm",
        timing: "Weeks 2 to 4",
        steps: [
          { title: "Complete planned movement sessions each week", owner: "user", cadence: "weekly" },
          { title: "Log one quick progress entry each week", owner: "user", cadence: "weekly" },
        ],
      },
      {
        name: "Adjust and sustain",
        timing: "Month 2 onward",
        steps: [{ title: "Review 4-week trend and adjust pace", owner: "one" }],
      },
    ],
  },
  {
    id: "career",
    label: "Career",
    shortDescription: "Role switches, promotions, interviews, and leadership.",
    defaultMode: "achieve",
    keywords: ["job", "career", "promotion", "interview", "resume", "salary", "role", "manager"],
    questions: [
      {
        slot: "target",
        question: "What career milestone do you want to reach?",
        chips: ["Land a new role", "Earn a promotion", "Switch domains", "Grow impact", "Skip - you decide"],
      },
      {
        slot: "timeline",
        question: "When do you want to hit this milestone?",
        chips: ["Within 1 month", "Within 3 months", "Within 6 months", "Next review cycle", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Positioning and proof",
        timing: "Weeks 1 to 2",
        steps: [
          { title: "Define target role criteria and top 3 impact stories", owner: "user" },
          { title: "Refresh resume or promotion doc with outcomes", owner: "one" },
        ],
      },
      {
        name: "Outreach and prep",
        timing: "Weeks 3 to 6",
        steps: [
          { title: "Reach out to warm contacts or mentors weekly", owner: "user", cadence: "weekly" },
          { title: "Practice interview or case questions", owner: "one" },
        ],
      },
      {
        name: "Close the milestone",
        timing: "Final stretch",
        steps: [{ title: "Review offers or feedback and plan next move", owner: "one" }],
      },
    ],
  },
  {
    id: "money",
    label: "Money & Finance",
    shortDescription: "Savings targets, major purchases, debt payoff, and budgets.",
    defaultMode: "track",
    keywords: ["save", "money", "budget", "debt", "buy", "iphone", "laptop", "car", "finance", "emergency"],
    questions: [
      {
        slot: "budget",
        question: "What budget or savings target feels right?",
        chips: ["Under $500", "$500 to $1,500", "$1,500 to $5,000", "Flexible", "Skip - you decide"],
      },
      {
        slot: "timeline",
        question: "By when would you like to reach it?",
        chips: ["This month", "3 months", "6 months", "1 year", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Set target and baseline",
        timing: "Week 1",
        steps: [
          { title: "Record target amount, starting balance, and monthly comfort", owner: "user" },
          { title: "Spot 2 recurring expenses to trim gently", owner: "one" },
        ],
      },
      {
        name: "Automate monthly progress",
        timing: "Monthly",
        steps: [
          { title: "Set up monthly transfer after payday", owner: "user" },
          { title: "Log monthly checkpoint toward target", owner: "user", cadence: "monthly" },
        ],
      },
      {
        name: "Hit the milestone",
        timing: "Target date",
        steps: [{ title: "Verify target reached and plan next step", owner: "one" }],
      },
    ],
  },
  {
    id: "learning",
    label: "Learning & Skills",
    shortDescription: "Courses, languages, certifications, and deliberate practice.",
    defaultMode: "achieve",
    keywords: ["learn", "study", "course", "exam", "language", "coding", "python", "book", "skill"],
    questions: [
      {
        slot: "target",
        question: "What proof will show you learned it?",
        chips: ["Build a project", "Pass an exam", "Finish a course", "Daily practice streak", "Skip - you decide"],
      },
      {
        slot: "weekly_time",
        question: "How much weekly time is realistic?",
        chips: ["2 hours/week", "4 to 5 hours/week", "30 min daily", "Weekends only", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Pick one resource",
        timing: "Week 1",
        steps: [
          { title: "Choose one focused course or guide", owner: "one" },
          { title: "Schedule recurring weekly study blocks", owner: "user" },
        ],
      },
      {
        name: "Practice and apply",
        timing: "Weeks 2 to 8",
        steps: [{ title: "Complete weekly hands-on drills", owner: "user", cadence: "weekly" }],
      },
      {
        name: "Demonstrate mastery",
        timing: "Final week",
        steps: [{ title: "Ship capstone project or sit target exam", owner: "user" }],
      },
    ],
  },
  {
    id: "relationships",
    label: "Relationships",
    shortDescription: "Friends, partner, mentors, and staying genuinely connected.",
    defaultMode: "habit",
    keywords: ["friend", "partner", "date", "mentor", "relationship", "social", "reconnect"],
    questions: [
      {
        slot: "cadence",
        question: "What catch-up rhythm feels natural?",
        chips: ["Weekly", "Every 2 weeks", "Monthly", "Special occasion", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Set your rhythm",
        timing: "Week 1",
        steps: [{ title: "List the 3 to 5 people you want to stay close with", owner: "user" }],
      },
      {
        name: "Keep showing up",
        timing: "Ongoing",
        steps: [{ title: "Schedule one real catch-up on your calendar", owner: "user", cadence: "biweekly" }],
      },
    ],
  },
  {
    id: "family",
    label: "Family",
    shortDescription: "Parents, kids, gatherings, caregiving, and family milestones.",
    defaultMode: "project",
    keywords: ["family", "parents", "mom", "dad", "kids", "wedding", "anniversary", "birthday"],
    questions: [
      {
        slot: "timeline",
        question: "Is there a target date or an ongoing rhythm?",
        chips: ["This month", "Within 3 months", "Specific date", "Weekly habit", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Align with family",
        timing: "Week 1",
        steps: [{ title: "Confirm dates, preferences, and roles together", owner: "user" }],
      },
      {
        name: "Organize details",
        timing: "Weeks 2 to 3",
        steps: [{ title: "Build shared checklist of bookings or reminders", owner: "one" }],
      },
    ],
  },
  {
    id: "travel",
    label: "Travel",
    shortDescription: "Trips, flights, stays, and exploring a city or place.",
    defaultMode: "project",
    keywords: ["travel", "trip", "vacation", "flight", "hotel", "fremont", "visit", "city"],
    questions: [
      {
        slot: "place_intent",
        question: "What kind of plan are we making?",
        chips: ["Plan a trip", "Explore living there", "Local spots to visit", "Work or event visit", "Skip - you decide"],
      },
      {
        slot: "timeline",
        question: "When are you thinking of going?",
        chips: ["This month", "1 to 3 months", "Later this year", "Just exploring", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Lock dates and scope",
        timing: "Week 1",
        steps: [
          { title: "Confirm travel window and top 3 priorities", owner: "user" },
          { title: "Gather area notes, transit, and stay shortlist", owner: "one" },
        ],
      },
      {
        name: "Book and prepare",
        timing: "Weeks 2 to 3",
        steps: [
          { title: "Book core flights and stay within budget", owner: "user" },
          { title: "Build light itinerary and packing checklist", owner: "one" },
        ],
      },
    ],
  },
  {
    id: "home",
    label: "Home & Living",
    shortDescription: "Moving, decluttering, upgrades, and home maintenance.",
    defaultMode: "project",
    keywords: ["home", "apartment", "house", "move", "declutter", "renovate", "room", "furniture"],
    questions: [
      {
        slot: "timeline",
        question: "When do you want this finished?",
        chips: ["This weekend", "This month", "Within 3 months", "Step by step", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Scope and measure",
        timing: "Week 1",
        steps: [{ title: "Capture room needs, measurements, and budget cap", owner: "user" }],
      },
      {
        name: "Complete in chunks",
        timing: "Weeks 2 to 4",
        steps: [{ title: "Finish one focused area or vendor step at a time", owner: "user" }],
      },
    ],
  },
  {
    id: "creativity",
    label: "Creativity",
    shortDescription: "Writing, design, music, video, and personal side projects.",
    defaultMode: "project",
    keywords: ["write", "blog", "music", "design", "draw", "video", "youtube", "podcast", "creative"],
    questions: [
      {
        slot: "cadence",
        question: "How often can you create without burning out?",
        chips: ["30 min daily", "3 sessions a week", "Weekend sprints", "Flexible", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Outline concept",
        timing: "Week 1",
        steps: [{ title: "Write a rough one-page outline and finish line", owner: "user" }],
      },
      {
        name: "Draft and ship",
        timing: "Weeks 2 to 6",
        steps: [
          { title: "Complete weekly creation sessions", owner: "user", cadence: "weekly" },
          { title: "Polish and share finished work", owner: "user" },
        ],
      },
    ],
  },
  {
    id: "mind",
    label: "Mind & Wellbeing",
    shortDescription: "Focus, calm, journaling, meditation, and digital balance.",
    defaultMode: "habit",
    keywords: ["meditate", "mindfulness", "stress", "journal", "focus", "screen time", "calm", "wellbeing"],
    questions: [
      {
        slot: "trigger",
        question: "When is the easiest 5-minute anchor in your day?",
        chips: ["After waking up", "Midday reset", "Before bed", "Weekends", "Skip - you decide"],
      },
    ],
    stages: [
      {
        name: "Pick a tiny anchor",
        timing: "Week 1",
        steps: [{ title: "Choose a 5-minute daily anchor tied to an existing habit", owner: "user" }],
      },
      {
        name: "Keep the streak gentle",
        timing: "Weeks 2 to 4",
        steps: [{ title: "Practice at anchor time and log how you feel weekly", owner: "user", cadence: "weekly" }],
      },
    ],
  },
];

const ZONE_MAP = new Map<GoalZoneId, ClientGoalZone>(GOAL_ZONES.map((zone) => [zone.id, zone]));

export function getGoalZone(zoneId: GoalZoneId | null | undefined): ClientGoalZone | null {
  if (!zoneId) return null;
  return ZONE_MAP.get(zoneId) ?? null;
}

const BUYING_RE = /\b(buy|purchase|iphone|laptop|macbook|phone|car|bike|camera|tv|watch|headphones|upgrade)\b/i;

export function classifyGoalText(text: string): { zoneId: GoalZoneId; goalKind: GoalKind } {
  const clean = text.trim().toLowerCase();
  if (!clean) return { zoneId: "career", goalKind: "general" };
  if (BUYING_RE.test(clean)) return { zoneId: "money", goalKind: "buying" };
  let best: GoalZoneId = "career";
  let bestScore = 0;
  for (const zone of GOAL_ZONES) {
    const score = zone.keywords.reduce(
      (sum, keyword) => (clean.includes(keyword) ? sum + 1 : sum),
      0,
    );
    if (score > bestScore) {
      bestScore = score;
      best = zone.id;
    }
  }
  return { zoneId: best, goalKind: "general" };
}

export function detectDuplicateActiveGoal(title: string, goals: readonly Goal[]): Goal | null {
  const normalized = title.trim().toLowerCase();
  if (!normalized) return null;
  for (const goal of goals) {
    if (goal.status !== "active") continue;
    if (goal.title.trim().toLowerCase() === normalized) return goal;
  }
  return null;
}

export type GoalAnalyticsEventName =
  | "intake_started"
  | "question_asked"
  | "chip_tapped"
  | "free_text_answer"
  | "intake_abandoned"
  | "goal_created"
  | "first_step_accepted"
  | "checkin_configured"
  | "entry_logged"
  | "goal_completed";

export function trackGoalAnalyticsEvent(
  event: GoalAnalyticsEventName,
  properties: Record<string, string | number | boolean | null | undefined> = {},
): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent("hussh:goal-analytics", {
        detail: { event, timestamp: Date.now(), ...properties },
      }),
    );
  } catch {
    // Non-blocking observability hook.
  }
}
