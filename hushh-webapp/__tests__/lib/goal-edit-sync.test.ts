import { describe, expect, it } from "vitest";
import {
  detectTitleNumberCorrection,
  propagateGoalTitleEdit,
} from "@/lib/goals/goal-edit-sync";

describe("goal-edit-sync", () => {
  it("propagates a single numeric target change into outcome and step titles", () => {
    const prev = "Read 20 pages every evening";
    const next = "Read 15 pages every evening";

    expect(detectTitleNumberCorrection(prev, next)).toEqual({
      from: "20",
      to: "15",
      unit: "pages",
    });

    expect(
      propagateGoalTitleEdit(prev, next, "Read 20 pages every evening until January 31, 2027"),
    ).toBe("Read 15 pages every evening until January 31, 2027");

    expect(
      propagateGoalTitleEdit(prev, next, "Read 20 pages each evening and mark your bookmark"),
    ).toBe("Read 15 pages each evening and mark your bookmark");
  });

  it("does not alter unrelated dates or multi-word renames", () => {
    expect(
      propagateGoalTitleEdit(
        "Read 20 pages every evening",
        "Read 15 pages every evening",
        "Review progress on January 20, 2027",
      ),
    ).toBe("Review progress on January 20, 2027");

    expect(
      propagateGoalTitleEdit(
        "Walk every day",
        "Run 5 km three times a week",
        "Walk every day for 30 minutes",
      ),
    ).toBe("Walk every day for 30 minutes");
  });
});
