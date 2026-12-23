# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Canonical 10-zone versioned playbooks plus buying and place goal templates."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

GoalZoneId = Literal[
    "health",
    "career",
    "money",
    "learning",
    "relationships",
    "family",
    "travel",
    "home",
    "creativity",
    "mind",
]

GoalMode = Literal["achieve", "track", "habit", "project"]
StepOwner = Literal["user", "one"]

GOAL_ZONE_IDS: tuple[GoalZoneId, ...] = (
    "health",
    "career",
    "money",
    "learning",
    "relationships",
    "family",
    "travel",
    "home",
    "creativity",
    "mind",
)


@dataclass(frozen=True)
class PlaybookQuestion:
    slot: str
    question: str
    chips: tuple[str, ...]
    required: bool = True


@dataclass(frozen=True)
class PlaybookStepTemplate:
    title: str
    owner: StepOwner
    why: str
    done_criteria: str
    cadence: str | None = None


@dataclass(frozen=True)
class PlaybookStageTemplate:
    name: str
    timing: str
    steps: tuple[PlaybookStepTemplate, ...]


@dataclass(frozen=True)
class GoalPlaybook:
    id: str
    version: str
    zone_id: GoalZoneId
    label: str
    short_description: str
    default_mode: GoalMode
    keywords: tuple[str, ...]
    questions: tuple[PlaybookQuestion, ...]
    stages: tuple[PlaybookStageTemplate, ...]
    default_checkin_cadence: str = "weekly_sunday_9am"
    safety_note: str | None = None


BUYING_TEMPLATE = GoalPlaybook(
    id="buying-v1",
    version="1.0",
    zone_id="money",
    label="Buying",
    short_description="Research, compare prices, watch deals, and save receipts or warranty.",
    default_mode="project",
    keywords=(
        "buy",
        "purchase",
        "iphone",
        "laptop",
        "macbook",
        "phone",
        "car",
        "bike",
        "camera",
        "tv",
        "watch",
        "headphones",
        "appliance",
        "upgrade",
    ),
    questions=(
        PlaybookQuestion(
            slot="budget",
            question="What budget range feels right for this purchase?",
            chips=(
                "Under $500",
                "$500 to $1,000",
                "$1,000 to $1,500",
                "Flexible for the right model",
                "Skip - you decide",
            ),
        ),
        PlaybookQuestion(
            slot="priority",
            question="What matters most when choosing?",
            chips=(
                "Best value",
                "Best quality / features",
                "Lowest price",
                "Latest model",
                "Skip - you decide",
            ),
        ),
        PlaybookQuestion(
            slot="timeline",
            question="When do you want to buy?",
            chips=(
                "This week",
                "This month",
                "Within 3 months",
                "Wait for a deal",
                "Skip - you decide",
            ),
            required=False,
        ),
    ),
    stages=(
        PlaybookStageTemplate(
            name="Pick the right model",
            timing="Day 1 to 2",
            steps=(
                PlaybookStepTemplate(
                    title="Shortlist top 2 models matching your budget and priority",
                    owner="one",
                    why="Narrows noisy specs to clear trade-offs.",
                    done_criteria="Two concrete variants compared side by side.",
                ),
                PlaybookStepTemplate(
                    title="Confirm your preferred variant and storage or size",
                    owner="user",
                    why="Locks exact SKU before comparing prices.",
                    done_criteria="One target model selected.",
                ),
            ),
        ),
        PlaybookStageTemplate(
            name="Compare prices",
            timing="Day 2 to 4",
            steps=(
                PlaybookStepTemplate(
                    title="Check official retail price and authorized seller listings",
                    owner="one",
                    why="Establishes a verified price baseline with links.",
                    done_criteria="At least two current verified prices recorded.",
                ),
                PlaybookStepTemplate(
                    title="Check trade-in value or card offers if applicable",
                    owner="user",
                    why="Captures easy net savings without changing models.",
                    done_criteria="Net out-of-pocket estimate noted.",
                ),
            ),
        ),
        PlaybookStageTemplate(
            name="Watch for deals",
            timing="Until target date",
            steps=(
                PlaybookStepTemplate(
                    title="Track price drops against your target budget",
                    owner="one",
                    why="Avoids overpaying if a seasonal drop is close.",
                    done_criteria="Price alert or deal check active.",
                ),
                PlaybookStepTemplate(
                    title="Set aside purchase budget before checkout",
                    owner="user",
                    why="Keeps purchase comfortable for monthly cash flow.",
                    done_criteria="Budget ready.",
                ),
            ),
        ),
        PlaybookStageTemplate(
            name="Buy and keep records",
            timing="Purchase day",
            steps=(
                PlaybookStepTemplate(
                    title="Complete purchase from chosen verified seller",
                    owner="user",
                    why="Finishes the goal cleanly.",
                    done_criteria="Order placed and delivered.",
                ),
                PlaybookStepTemplate(
                    title="Save receipt and warranty details in private Files",
                    owner="one",
                    why="Makes returns, insurance, and warranty claims effortless later.",
                    done_criteria="Invoice and warranty expiry stored.",
                ),
            ),
        ),
    ),
)

PLACE_TEMPLATE = GoalPlaybook(
    id="place-v1",
    version="1.0",
    zone_id="travel",
    label="Place or City Goal",
    short_description="Clarify whether you are visiting, researching, or relocating.",
    default_mode="project",
    keywords=("fremont", "visit", "move to", "relocate", "city", "trip to", "explore"),
    questions=(
        PlaybookQuestion(
            slot="place_intent",
            question="How would you like to plan around this place?",
            chips=(
                "Plan a trip",
                "Explore living or moving there",
                "Local spots and things to do",
                "Work or event visit",
                "Skip - you decide",
            ),
        ),
        PlaybookQuestion(
            slot="timeline",
            question="What timeframe are you aiming for?",
            chips=(
                "This month",
                "In 1 to 3 months",
                "Later this year",
                "Just exploring",
                "Skip - you decide",
            ),
        ),
    ),
    stages=(
        PlaybookStageTemplate(
            name="Define scope",
            timing="Week 1",
            steps=(
                PlaybookStepTemplate(
                    title="Lock dates, duration, and must-see priorities",
                    owner="user",
                    why="Anchors logistics and budget.",
                    done_criteria="Target dates and top 3 priorities set.",
                ),
                PlaybookStepTemplate(
                    title="Gather key area notes, transit, and neighborhood basics",
                    owner="one",
                    why="Saves research hours upfront.",
                    done_criteria="Shortlist summary ready.",
                ),
            ),
        ),
        PlaybookStageTemplate(
            name="Bookings and logistics",
            timing="Weeks 2 to 3",
            steps=(
                PlaybookStepTemplate(
                    title="Compare travel and stay options within budget",
                    owner="one",
                    why="Surfaces clear options without tab overload.",
                    done_criteria="Top 2 options reviewed.",
                ),
                PlaybookStepTemplate(
                    title="Confirm bookings and calendar holds",
                    owner="user",
                    why="Prevents schedule clashes and price jumps.",
                    done_criteria="Bookings saved.",
                ),
            ),
        ),
        PlaybookStageTemplate(
            name="Ready to go",
            timing="Final week",
            steps=(
                PlaybookStepTemplate(
                    title="Finalize day-by-day checklist and essentials",
                    owner="one",
                    why="Keeps travel smooth.",
                    done_criteria="Checklist ready.",
                ),
            ),
        ),
    ),
)

GOAL_PLAYBOOKS: dict[GoalZoneId, GoalPlaybook] = {
    "health": GoalPlaybook(
        id="health-v1",
        version="1.0",
        zone_id="health",
        label="Health & Fitness",
        short_description="Weight, strength, stamina, sleep, and sustainable daily routines.",
        default_mode="track",
        keywords=(
            "weight",
            "lose",
            "gain",
            "fitness",
            "workout",
            "gym",
            "run",
            "marathon",
            "sleep",
            "steps",
            "health",
            "diet",
            "protein",
            "kg",
            "lb",
            "lbs",
        ),
        questions=(
            PlaybookQuestion(
                slot="target",
                question="What specific health target are you aiming for?",
                chips=(
                    "Lose weight steadily",
                    "Build strength / muscle",
                    "Run a 5K or 10K",
                    "Improve sleep and energy",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="baseline",
                question="Where are you starting from today?",
                chips=(
                    "Just getting started",
                    "Active 1 to 2 days a week",
                    "Active 3+ days a week",
                    "Share current number in chat",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="timeline",
                question="What timeline feels realistic and sustainable?",
                chips=(
                    "4 weeks",
                    "3 months",
                    "6 months",
                    "Ongoing habit",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="boundary",
                question="Any boundaries I should respect (injuries, schedule, food preferences)?",
                chips=(
                    "Home workouts only",
                    "Vegetarian / plant-forward",
                    "Busy weekdays (30 min max)",
                    "No special restrictions",
                    "Skip - you decide",
                ),
                required=False,
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Baseline and setup",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Record starting baseline and weekly check-in day",
                        owner="user",
                        why="Gives honest progress tracking instead of guesswork.",
                        done_criteria="Starting entry logged.",
                    ),
                    PlaybookStepTemplate(
                        title="Block realistic weekly workout windows on your schedule",
                        owner="one",
                        why="Protected time beats relying on motivation.",
                        done_criteria="Weekly routine slots chosen.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Build steady rhythm",
                timing="Weeks 2 to 4",
                steps=(
                    PlaybookStepTemplate(
                        title="Complete your planned movement sessions each week",
                        owner="user",
                        why="Consistency builds momentum faster than intensity.",
                        done_criteria="3+ weeks of steady sessions.",
                        cadence="weekly",
                    ),
                    PlaybookStepTemplate(
                        title="Log one quick progress entry each week",
                        owner="user",
                        why="Shows trend without daily obsession.",
                        done_criteria="Weekly entry logged.",
                        cadence="weekly",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Adjust and sustain",
                timing="Month 2 onward",
                steps=(
                    PlaybookStepTemplate(
                        title="Review 4-week trend and adjust pace or recovery",
                        owner="one",
                        why="Keeps progress safe and realistic.",
                        done_criteria="Pace reviewed against baseline.",
                    ),
                ),
            ),
        ),
        safety_note=(
            "Aim for steady, sustainable progress (around 0.5 kg per week for weight loss). "
            "Never suggest extreme calorie deficits or medical prescriptions."
        ),
    ),
    "career": GoalPlaybook(
        id="career-v1",
        version="1.0",
        zone_id="career",
        label="Career",
        short_description="Role transitions, promotions, interviews, portfolio, and leadership.",
        default_mode="achieve",
        keywords=(
            "job",
            "career",
            "promotion",
            "interview",
            "resume",
            "linkedin",
            "salary",
            "role",
            "manager",
            "engineer",
            "founder",
            "startup",
            "switch",
        ),
        questions=(
            PlaybookQuestion(
                slot="target",
                question="What career milestone do you want to reach?",
                chips=(
                    "Land a new role",
                    "Earn a promotion",
                    "Switch domains",
                    "Grow leadership impact",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="timeline",
                question="When do you want to hit this milestone?",
                chips=(
                    "Within 1 month",
                    "Within 3 months",
                    "Within 6 months",
                    "Next review cycle",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="blocker",
                question="What is the biggest gap to close first?",
                chips=(
                    "Resume and portfolio polish",
                    "Interview practice",
                    "Visibility and networking",
                    "Closing a skill gap",
                    "Skip - you decide",
                ),
                required=False,
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Positioning and proof",
                timing="Weeks 1 to 2",
                steps=(
                    PlaybookStepTemplate(
                        title="Define target role criteria and top 3 impact stories",
                        owner="user",
                        why="Sharpens every conversation and resume bullet.",
                        done_criteria="Role criteria and 3 proof points written.",
                    ),
                    PlaybookStepTemplate(
                        title="Refresh resume or promotion doc with measurable outcomes",
                        owner="one",
                        why="Turns daily work into clear evidence.",
                        done_criteria="Updated draft reviewed.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Outreach and preparation",
                timing="Weeks 3 to 6",
                steps=(
                    PlaybookStepTemplate(
                        title="Reach out to target contacts or schedule mentor check-ins",
                        owner="user",
                        why="Warm referrals and feedback accelerate outcomes.",
                        done_criteria="Weekly outreach target met.",
                        cadence="weekly",
                    ),
                    PlaybookStepTemplate(
                        title="Run focused interview or case prep drills",
                        owner="one",
                        why="Builds calm execution under time pressure.",
                        done_criteria="Mock practice completed.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Close the milestone",
                timing="Final stretch",
                steps=(
                    PlaybookStepTemplate(
                        title="Review offers or feedback and plan negotiation points",
                        owner="one",
                        why="Protects compensation and role scope.",
                        done_criteria="Decision criteria and next step confirmed.",
                    ),
                ),
            ),
        ),
    ),
    "money": GoalPlaybook(
        id="money-v1",
        version="1.0",
        zone_id="money",
        label="Money & Finance",
        short_description="Savings targets, debt payoff, major purchases, and monthly budgets.",
        default_mode="track",
        keywords=(
            "save",
            "savings",
            "budget",
            "debt",
            "emergency fund",
            "invest",
            "money",
            "finance",
            "house",
            "down payment",
            "rent",
            "expense",
            "retirement",
        ),
        questions=(
            PlaybookQuestion(
                slot="target",
                question="What money milestone are you aiming for?",
                chips=(
                    "Build emergency fund",
                    "Save for a big purchase",
                    "Pay down debt",
                    "Tighten monthly spending",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="monthly_comfort",
                question="Roughly how much feels comfortable to set aside each month?",
                chips=(
                    "Under $300 / month",
                    "$300 to $750 / month",
                    "$750 to $1,500 / month",
                    "Help me figure it out",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="timeline",
                question="By when would you like to reach it?",
                chips=(
                    "3 months",
                    "6 months",
                    "1 year",
                    "Flexible",
                    "Skip - you decide",
                ),
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Set the target and baseline",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Record target amount, starting balance, and monthly transfer",
                        owner="user",
                        why="Makes progress measurable from day one.",
                        done_criteria="Baseline and monthly number set.",
                    ),
                    PlaybookStepTemplate(
                        title="Spot 2 recurring expenses that can free up cash flow",
                        owner="one",
                        why="Finds room in the budget without painful cuts.",
                        done_criteria="Two concrete savings opportunities listed.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Automate monthly progress",
                timing="Monthly",
                steps=(
                    PlaybookStepTemplate(
                        title="Automate monthly transfer right after payday",
                        owner="user",
                        why="Removes willpower from saving.",
                        done_criteria="Recurring transfer set.",
                    ),
                    PlaybookStepTemplate(
                        title="Log monthly checkpoint toward your target",
                        owner="user",
                        why="Keeps timeline accurate.",
                        done_criteria="Monthly progress entry recorded.",
                        cadence="monthly",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Hit the milestone",
                timing="Target date",
                steps=(
                    PlaybookStepTemplate(
                        title="Verify target reached and decide next money priority",
                        owner="one",
                        why="Turns a finished target into lasting security.",
                        done_criteria="Target confirmed.",
                    ),
                ),
            ),
        ),
        safety_note=(
            "Never recommend specific lenders, interest rates, securities, or tax positions. "
            "Keep raw account balances out of saved goal text unless requested."
        ),
    ),
    "learning": GoalPlaybook(
        id="learning-v1",
        version="1.0",
        zone_id="learning",
        label="Learning & Skills",
        short_description="Courses, languages, certifications, coding, and deliberate practice.",
        default_mode="achieve",
        keywords=(
            "learn",
            "study",
            "course",
            "exam",
            "certification",
            "language",
            "spanish",
            "coding",
            "python",
            "guitar",
            "read",
            "book",
            "skill",
        ),
        questions=(
            PlaybookQuestion(
                slot="target",
                question="What concrete proof will show you learned it?",
                chips=(
                    "Build a real project",
                    "Pass an exam or certification",
                    "Hold a 10-minute conversation",
                    "Finish a structured course",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="weekly_time",
                question="How much weekly study time is realistic?",
                chips=(
                    "2 hours / week",
                    "4 to 5 hours / week",
                    "30 min daily",
                    "Weekends only",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="timeline",
                question="What target date works best?",
                chips=("1 month", "3 months", "6 months", "Self-paced", "Skip - you decide"),
                required=False,
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Pick one focused resource",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Choose one core course or guide and ignore extra tabs",
                        owner="one",
                        why="Prevents tutorial hopping.",
                        done_criteria="Single syllabus selected.",
                    ),
                    PlaybookStepTemplate(
                        title="Schedule recurring study blocks each week",
                        owner="user",
                        why="Protects focused learning time.",
                        done_criteria="Weekly study slots booked.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Practice and apply",
                timing="Weeks 2 to 8",
                steps=(
                    PlaybookStepTemplate(
                        title="Complete weekly lessons and hands-on drills",
                        owner="user",
                        why="Active recall beats passive watching.",
                        done_criteria="Weekly milestone completed.",
                        cadence="weekly",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Demonstrate mastery",
                timing="Final week",
                steps=(
                    PlaybookStepTemplate(
                        title="Ship capstone project or sit target exam",
                        owner="user",
                        why="Locks in real capability.",
                        done_criteria="Observable outcome completed.",
                    ),
                ),
            ),
        ),
    ),
    "relationships": GoalPlaybook(
        id="relationships-v1",
        version="1.0",
        zone_id="relationships",
        label="Relationships",
        short_description="Staying close with friends, partner, mentors, and community.",
        default_mode="habit",
        keywords=(
            "friend",
            "friends",
            "partner",
            "date",
            "mentor",
            "relationship",
            "social",
            "network",
            "reconnect",
        ),
        questions=(
            PlaybookQuestion(
                slot="focus",
                question="Who do you want to invest more time with?",
                chips=(
                    "Close friends",
                    "Partner / spouse",
                    "Mentors and peers",
                    "New local community",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="cadence",
                question="What rhythm feels natural?",
                chips=(
                    "Weekly",
                    "Every 2 weeks",
                    "Monthly",
                    "Special occasion",
                    "Skip - you decide",
                ),
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Set your rhythm",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="List the 3 to 5 people you want to stay close with",
                        owner="user",
                        why="Focus beats vague intentions.",
                        done_criteria="Shortlist set.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Keep showing up",
                timing="Ongoing",
                steps=(
                    PlaybookStepTemplate(
                        title="Reach out and book one real catch-up on the calendar",
                        owner="user",
                        why="Dates on the calendar actually happen.",
                        done_criteria="Catch-up scheduled.",
                        cadence="biweekly",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Reflect and sustain",
                timing="Monthly",
                steps=(
                    PlaybookStepTemplate(
                        title="Check who you have not caught up with recently",
                        owner="one",
                        why="Keeps bonds warm gently.",
                        done_criteria="Next outreach picked.",
                    ),
                ),
            ),
        ),
    ),
    "family": GoalPlaybook(
        id="family-v1",
        version="1.0",
        zone_id="family",
        label="Family",
        short_description="Parents, kids, milestones, trips, caregiving, and family rhythms.",
        default_mode="project",
        keywords=(
            "family",
            "parents",
            "mom",
            "dad",
            "kids",
            "child",
            "wedding",
            "anniversary",
            "reunion",
            "birthday",
        ),
        questions=(
            PlaybookQuestion(
                slot="focus",
                question="What family goal or milestone are we planning?",
                chips=(
                    "Regular calls or visits",
                    "Family trip or gathering",
                    "Kids routine or milestone",
                    "Parents support / logistics",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="timeline",
                question="Is there a target date or ongoing rhythm?",
                chips=(
                    "This month",
                    "Within 3 months",
                    "Specific date",
                    "Weekly habit",
                    "Skip - you decide",
                ),
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Align with family",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Confirm dates, preferences, and key roles with family",
                        owner="user",
                        why="Avoids last-minute surprises.",
                        done_criteria="Shared plan agreed.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Organize details",
                timing="Weeks 2 to 3",
                steps=(
                    PlaybookStepTemplate(
                        title="Create clear checklist of bookings, gifts, or reminders",
                        owner="one",
                        why="Keeps every detail in one place.",
                        done_criteria="Checklist confirmed.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Follow through",
                timing="Target window",
                steps=(
                    PlaybookStepTemplate(
                        title="Complete final reminders and enjoy the moment",
                        owner="user",
                        why="Turns planning into quality time.",
                        done_criteria="Milestone completed.",
                    ),
                ),
            ),
        ),
    ),
    "travel": GoalPlaybook(
        id="travel-v1",
        version="1.0",
        zone_id="travel",
        label="Travel",
        short_description="Trips, flights, stays, itineraries, and city exploration.",
        default_mode="project",
        keywords=(
            "travel",
            "trip",
            "vacation",
            "flight",
            "hotel",
            "passport",
            "visa",
            "itinerary",
            "weekend getaway",
        ),
        questions=(
            PlaybookQuestion(
                slot="timeline",
                question="When are you thinking of going?",
                chips=(
                    "Next weekend",
                    "This month",
                    "1 to 3 months",
                    "Later this year",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="budget",
                question="What travel style fits best?",
                chips=(
                    "Budget-friendly",
                    "Balanced comfort",
                    "Treat myself",
                    "Not sure yet",
                    "Skip - you decide",
                ),
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Lock dates and route",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Confirm travel window, companions, and documents needed",
                        owner="user",
                        why="Prevents visa or calendar conflicts.",
                        done_criteria="Dates and travel group confirmed.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Book core logistics",
                timing="Weeks 2 to 3",
                steps=(
                    PlaybookStepTemplate(
                        title="Compare flights and stays near your priority areas",
                        owner="one",
                        why="Saves hours of searching.",
                        done_criteria="Flights and stay booked.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Prep and pack",
                timing="Final week",
                steps=(
                    PlaybookStepTemplate(
                        title="Build light itinerary and packing checklist",
                        owner="one",
                        why="Keeps the trip relaxed.",
                        done_criteria="Packing list ready.",
                    ),
                ),
            ),
        ),
    ),
    "home": GoalPlaybook(
        id="home-v1",
        version="1.0",
        zone_id="home",
        label="Home & Living",
        short_description="Moving, decluttering, renovations, setup, and home maintenance.",
        default_mode="project",
        keywords=(
            "home",
            "apartment",
            "house",
            "move",
            "moving",
            "declutter",
            "renovate",
            "room",
            "furniture",
            "kitchen",
            "garden",
        ),
        questions=(
            PlaybookQuestion(
                slot="scope",
                question="What part of home life are we tackling?",
                chips=(
                    "Declutter and organize",
                    "Moving / new place",
                    "Room upgrade",
                    "Home maintenance",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="timeline",
                question="When do you want this finished?",
                chips=(
                    "This weekend",
                    "This month",
                    "Within 3 months",
                    "Step by step",
                    "Skip - you decide",
                ),
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Scope and measurements",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Capture room needs, measurements, and budget cap",
                        owner="user",
                        why="Prevents buying wrong sizes or overspending.",
                        done_criteria="Scope notes captured.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Execute in chunks",
                timing="Weeks 2 to 4",
                steps=(
                    PlaybookStepTemplate(
                        title="Complete one focused zone or vendor step at a time",
                        owner="user",
                        why="Visible progress keeps momentum high.",
                        done_criteria="Core tasks done.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Wrap up",
                timing="Final step",
                steps=(
                    PlaybookStepTemplate(
                        title="Do final walkthrough and save receipts or manuals",
                        owner="one",
                        why="Easy reference for future repairs.",
                        done_criteria="Project closed cleanly.",
                    ),
                ),
            ),
        ),
    ),
    "creativity": GoalPlaybook(
        id="creativity-v1",
        version="1.0",
        zone_id="creativity",
        label="Creativity",
        short_description="Writing, design, music, video, art, and personal side projects.",
        default_mode="project",
        keywords=(
            "write",
            "book",
            "blog",
            "music",
            "song",
            "design",
            "draw",
            "paint",
            "video",
            "youtube",
            "podcast",
            "creative",
            "side project",
        ),
        questions=(
            PlaybookQuestion(
                slot="output",
                question="What do you want to finish or publish?",
                chips=(
                    "A written piece or book",
                    "Video or podcast",
                    "Design / art project",
                    "Music or side project",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="cadence",
                question="How often can you create without burning out?",
                chips=(
                    "30 min daily",
                    "3 sessions a week",
                    "Weekend sprints",
                    "Flexible",
                    "Skip - you decide",
                ),
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Outline the concept",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Write a rough one-page outline and finish criteria",
                        owner="user",
                        why="Gives creative work clear edges.",
                        done_criteria="Outline saved.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Draft consistently",
                timing="Weeks 2 to 6",
                steps=(
                    PlaybookStepTemplate(
                        title="Complete weekly creation sessions before editing",
                        owner="user",
                        why="Drafting and editing work best separately.",
                        done_criteria="First full draft complete.",
                        cadence="weekly",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Polish and ship",
                timing="Final week",
                steps=(
                    PlaybookStepTemplate(
                        title="Edit, review, and share or publish your work",
                        owner="user",
                        why="Shipping builds real confidence.",
                        done_criteria="Work shared or archived as done.",
                    ),
                ),
            ),
        ),
    ),
    "mind": GoalPlaybook(
        id="mind-v1",
        version="1.0",
        zone_id="mind",
        label="Mind & Wellbeing",
        short_description="Focus, stress relief, journaling, meditation, and digital balance.",
        default_mode="habit",
        keywords=(
            "meditate",
            "meditation",
            "mindfulness",
            "stress",
            "anxiety",
            "journal",
            "focus",
            "screen time",
            "calm",
            "wellbeing",
            "balance",
        ),
        questions=(
            PlaybookQuestion(
                slot="focus",
                question="What would make your days feel calmer or clearer?",
                chips=(
                    "Daily mindfulness / meditation",
                    "Less screen time",
                    "Evening journaling",
                    "Better work-life boundaries",
                    "Skip - you decide",
                ),
            ),
            PlaybookQuestion(
                slot="trigger",
                question="When is the easiest anchor time in your day?",
                chips=(
                    "Right after waking up",
                    "Midday reset",
                    "Before bed",
                    "Weekends",
                    "Skip - you decide",
                ),
            ),
        ),
        stages=(
            PlaybookStageTemplate(
                name="Pick a tiny anchor",
                timing="Week 1",
                steps=(
                    PlaybookStepTemplate(
                        title="Choose a 5-minute daily anchor tied to an existing habit",
                        owner="user",
                        why="Small habits survive busy weeks.",
                        done_criteria="Anchor time selected.",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Build the streak gently",
                timing="Weeks 2 to 4",
                steps=(
                    PlaybookStepTemplate(
                        title="Practice at your anchor time and note how you feel",
                        owner="user",
                        why="Reinforces calm without guilt.",
                        done_criteria="Consistent weekly check-ins logged.",
                        cadence="weekly",
                    ),
                ),
            ),
            PlaybookStageTemplate(
                name="Keep what works",
                timing="Monthly",
                steps=(
                    PlaybookStepTemplate(
                        title="Review what lowered stress most and simplify the rest",
                        owner="one",
                        why="Keeps wellbeing effortless.",
                        done_criteria="Routine tuned.",
                    ),
                ),
            ),
        ),
    ),
}


def get_goal_playbook(zone_id: str, *, goal_kind: str = "general") -> GoalPlaybook:
    if goal_kind == "buying":
        return BUYING_TEMPLATE
    if goal_kind == "place":
        return PLACE_TEMPLATE
    key = zone_id.strip().lower()
    if key in GOAL_PLAYBOOKS:
        return GOAL_PLAYBOOKS[key]  # type: ignore[index]
    return GOAL_PLAYBOOKS["career"]


def list_goal_playbooks() -> list[GoalPlaybook]:
    return [GOAL_PLAYBOOKS[zone_id] for zone_id in GOAL_ZONE_IDS]
