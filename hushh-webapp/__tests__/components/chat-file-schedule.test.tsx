import { canReviewPodSchedule, readPodScheduleProposal } from "@/lib/agent/pod-schedule-proposal";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatScheduleControlReview } from "@/components/scheduled-tasks/chat-schedule-control-review";
import { ChatAgentScheduleReview } from "@/components/scheduled-tasks/chat-agent-schedule-review";
import { ChatFileScheduleCard } from "@/components/scheduled-tasks/chat-file-schedule-card";
import { snapshotActiveA2uiBridges } from "@/lib/a2ui/active-bridge-registry";
import { readFileScheduleProposal } from "@/lib/agent/file-schedule-proposal";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import type { Goal } from "@/lib/goals/goal-model";
import { FILE_ORGANIZATION_TEMPLATE, ONE_TASK_TEMPLATE, PodScheduledTasksClient,
  type ScheduledApprovalReview, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

const mocks = vi.hoisted(() => ({ hosting: "pod", settings: vi.fn(), list: vi.fn(), entry: vi.fn() }));
vi.mock("@/lib/files/service", () => ({ FilesService: mocks }));
vi.mock("@/lib/files/use-files-connection", () => ({ withUnlockedFilesConnection: (_credentials: unknown,
  run: (hosting: string) => Promise<unknown>) => run(mocks.hosting) }));

const file = { id: "f".repeat(32), name: "Minutes.txt", kind: "file", state: "ready", revision: 3 };
const taskId = `schedule_${"a".repeat(32)}`;
const credentials = { userId: "owner", vaultKey: "test-key", vaultOwnerToken: "test-token" };
const scheduledAt = Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000;

describe("private Files schedule review in Chat", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    publishValidatedAuthSessionOwner("owner");
    mocks.hosting = "pod";
    mocks.settings.mockReset().mockResolvedValue({ revision: 2, analysis: true, backgroundAvailable: true, excluded: [] });
    mocks.list.mockReset().mockResolvedValue({ entries: [file], cursor: "" });
    mocks.entry.mockReset().mockResolvedValue(file);
    vi.spyOn(PodScheduledTasksClient.prototype, "status").mockResolvedValue({
      available: true, code: null, authorization_limit_at: Math.floor(Date.now() / 1000) + 172800,
      templates: [FILE_ORGANIZATION_TEMPLATE], repeat_modes: ["once", "daily", "weekly", "monthly"], tasks: [],
    });
  });

  it("binds UAT creation to the exact review and leaves saved-run control on Dev", () => {
    const terms = readPodScheduleProposal({
      status: "proposal_ready", type: "pod.scheduled_task", title: "Meeting notes",
      instruction: "Prepare my notes.", repeat: "once", timezone: "UTC",
      run_at: new Date(scheduledAt).toISOString().replace(".000Z", "+00:00"),
    });
    if (!terms) throw new Error("Valid schedule required");
    const control = { operation: "resume", query: "", referToLast: true } as const;
    expect(canReviewPodSchedule(terms, "uat")).toBe(true);
    expect(canReviewPodSchedule(terms, "development")).toBe(true);
    expect(canReviewPodSchedule(control, "uat")).toBe(false);
    expect(canReviewPodSchedule(control, "development")).toBe(true);
    expect(canReviewPodSchedule(terms, null)).toBe(false);
    expect(canReviewPodSchedule(control, null)).toBe(false);
    const schedule = vi.spyOn(PodScheduledTasksClient.prototype, "scheduleOne");
    const onDismiss = vi.fn();
    const onReply = vi.fn();
    render(<ChatAgentScheduleReview ownerId={credentials.userId} disabled={false}
      proposal={terms} goalCredentials={credentials} onScheduled={vi.fn()}
      onReply={onReply} onDismiss={onDismiss} />);
    expect(screen.getByRole("button", { name: "Confirm schedule" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onReply).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("schedules the explicitly confirmed inline request once under an uncertain acknowledgement", async () => {
    const runAt = scheduledAt / 1000;
    vi.mocked(PodScheduledTasksClient.prototype.status).mockResolvedValue({
      available: true, code: null, authorization_limit_at: runAt + 3600,
      templates: [ONE_TASK_TEMPLATE], tasks: [],
    });
    const schedule = vi.spyOn(PodScheduledTasksClient.prototype, "scheduleOne")
      .mockRejectedValueOnce(new Error("connection closed"))
      .mockResolvedValueOnce({ id: taskId, title: "Next meeting prep", state: "scheduled",
        revision: 1, capability: ONE_TASK_TEMPLATE, repeat: "once", timezone: "UTC",
        next_run_at: runAt, authorization_expires_at: runAt + 1800, last_run: null });
    const onScheduled = vi.fn();
    render(<ChatAgentScheduleReview ownerId={credentials.userId} disabled={false}
      proposal={{ title: "Next meeting prep", instruction: "Prepare a private brief.",
        repeat: "once", timezone: "UTC", runAt, endsAt: null }}
      onReply={vi.fn()} onDismiss={vi.fn()} onScheduled={onScheduled} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(schedule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm schedule" }));
    fireEvent.click(await screen.findByRole("button", { name: "Retry scheduling" }));
    await waitFor(() => expect(onScheduled).toHaveBeenCalledExactlyOnceWith("scheduled", taskId));
    expect(schedule.mock.calls[0]?.[0]).toEqual(schedule.mock.calls[1]?.[0]);
    expect(schedule.mock.calls[0]?.[0]).toMatchObject({
      title: "Next meeting prep", goal: "Prepare a private brief.", expiresAt: runAt + 1800, runAt,
    });
  });

  it("requires an explicit match before scheduling against a duplicate goal title", async () => {
    const runAt = scheduledAt / 1000;
    const goal = { id: "goal_original", title: "Workshop", outcome: "Prepare materials", status: "active" } as Goal;
    const revised = { ...goal, id: "goal_revised", outcome: "Confirm attendance" };
    vi.spyOn(GoalsPkmService, "loadWorkspace").mockResolvedValue({
      goals: [goal, revised, { ...goal, id: "goal_other", title: "Other plan" }], tasks: [],
    });
    vi.mocked(PodScheduledTasksClient.prototype.status).mockResolvedValue({
      available: true, code: null, authorization_limit_at: runAt + 3600,
      templates: [ONE_TASK_TEMPLATE], goal_links_available: true, tasks: [],
    });
    const schedule = vi.spyOn(PodScheduledTasksClient.prototype, "scheduleOne").mockResolvedValue({
      id: taskId, title: "Workshop prep", state: "scheduled", revision: 1, capability: ONE_TASK_TEMPLATE,
      repeat: "once", timezone: "UTC", next_run_at: runAt, authorization_expires_at: runAt + 1800,
      last_run: null,
    });
    render(<ChatAgentScheduleReview ownerId={credentials.userId} goalCredentials={credentials} disabled={false}
      proposal={{ title: "Workshop prep", instruction: "Read the current workshop plan.",
        goalTitle: "Workshop", repeat: "once", timezone: "UTC", runAt, endsAt: null }}
      onReply={vi.fn()} onDismiss={vi.fn()} onScheduled={vi.fn()} />);
    const match = await screen.findByRole("button", { name: "Workshop · Confirm attendance" });
    expect(screen.queryByRole("button", { name: "Confirm schedule" })).not.toBeInTheDocument();
    expect(screen.queryByText("Other plan")).not.toBeInTheDocument();
    expect(schedule).not.toHaveBeenCalled();
    fireEvent.click(match);
    expect(schedule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm schedule" }));
    await waitFor(() => expect(schedule).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ goalId: "goal_revised" }), expect.any(AbortSignal),
    ));
  });

  it("pauses and resumes the same reviewed schedule from inline Chat", async () => {
    const runAt = scheduledAt / 1000;
    const task = { id: taskId, title: "Pending work", state: "scheduled", revision: 1,
      capability: ONE_TASK_TEMPLATE, repeat: "daily", timezone: "UTC",
      next_run_at: runAt, authorization_expires_at: runAt + 3600, last_run: null } as const;
    const paused = { ...task, state: "paused", revision: 2 } as const;
    const unrelated = { ...paused, id: `schedule_${"b".repeat(32)}`, title: "Other run" };
    const report = { available: true, code: null, authorization_limit_at: runAt + 3600,
      templates: [ONE_TASK_TEMPLATE] };
    vi.mocked(PodScheduledTasksClient.prototype.status)
      .mockResolvedValueOnce({ ...report, tasks: [task] })
      .mockResolvedValueOnce({ ...report, tasks: [unrelated, paused] });
    const control = vi.spyOn(PodScheduledTasksClient.prototype, "control")
      .mockResolvedValueOnce(paused).mockResolvedValueOnce({ ...task, revision: 3 });
    const onSettled = vi.fn();
    const view = render(<ChatScheduleControlReview key="pause" ownerId={credentials.userId}
      offer={{ operation: "pause", query: "Pending work", referToLast: false }}
      disabled={false} onSettled={onSettled} onDismiss={vi.fn()} />);
    const pause = await screen.findByRole("button", { name: "Pause run" });
    expect(control).not.toHaveBeenCalled();
    fireEvent.click(pause);
    expect(pause).toHaveTextContent("Pausing…");
    expect(screen.getByRole("button", { name: "Cancel run" })).toBeDisabled();
    await waitFor(() => expect(onSettled).toHaveBeenLastCalledWith(paused, "paused"));
    view.rerender(<ChatScheduleControlReview key="resume" ownerId={credentials.userId}
      offer={{ operation: "resume", query: "", referToLast: true }} recentScheduleId={taskId}
      disabled={false} onSettled={onSettled} onDismiss={vi.fn()} />);
    const resume = await screen.findByRole("button", { name: "Resume run" });
    expect(screen.queryByText(unrelated.title)).not.toBeInTheDocument();
    expect(control).toHaveBeenCalledTimes(1);
    fireEvent.click(resume);
    expect(resume).toHaveTextContent("Resuming…");
    expect(screen.getByRole("button", { name: "Cancel run" })).toBeDisabled();
    await waitFor(() => expect(onSettled).toHaveBeenLastCalledWith({ ...task, revision: 3 }, "scheduled"));
    expect(control.mock.calls.map(([target, operation]) => [target.id, target.revision, operation]))
      .toEqual([[taskId, 1, "pause"], [taskId, 2, "resume"]]);
  });

  it("continues the exact parked occurrence only after inline Allow once", async () => {
    const runAt = scheduledAt / 1000;
    const occurrenceId = "c".repeat(32);
    const task: ScheduledTask = { id: taskId, title: "Send workshop reminder", state: "needs_review", revision: 2,
      capability: ONE_TASK_TEMPLATE, repeat: "once", timezone: "UTC",
      next_run_at: runAt, authorization_expires_at: runAt + 3600, review_available: true,
      last_run: { id: occurrenceId, state: "needs_review", started_at: runAt } };
    const completed: ScheduledTask = { ...task, revision: 4, state: "completed", review_available: false,
      last_run: { id: occurrenceId, state: "completed", started_at: runAt } };
    const approval = { proposalId: "test-proposal", pendingHandle: "test-pending", connectorId: "gmail",
      toolName: "propose_scheduled_gmail_send", receipt: "r".repeat(32) };
    const review: ScheduledApprovalReview = { scheduleId: taskId, occurrenceId, revision: 3,
      confirmationId: "test-confirmation", preview: {
        ...approval, kind: "pod_action_review", version: 1, reviewKind: "pod_action_v1",
        connectorLabel: "Gmail", toolLabel: "Send mail", expiresAt: new Date(Date.now() + 60_000).toISOString(),
        arguments: { subject: "Workshop reminder" },
        podActionReview: { kind: "pod_action_review_v1", ownerId: credentials.userId, hushhId: "pod",
          podKeyId: "test", environment: "dev", epoch: 1, conversationId: `scheduled_${occurrenceId}`,
          connectorId: approval.connectorId, toolName: approval.toolName, callId: "test",
          proposalId: approval.proposalId, proposalKind: "gmail_mailbox" },
      } };
    const status = { available: true, code: null, authorization_limit_at: runAt + 3600, templates: [ONE_TASK_TEMPLATE] };
    vi.mocked(PodScheduledTasksClient.prototype.status)
      .mockResolvedValueOnce({ ...status, tasks: [task] })
      .mockResolvedValueOnce({ ...status, tasks: [completed] });
    vi.spyOn(PodScheduledTasksClient.prototype, "reviewParkedRun").mockResolvedValue(review);
    const resume = vi.spyOn(PodScheduledTasksClient.prototype, "continueParkedRun").mockResolvedValue(completed);
    render(<ChatScheduleControlReview ownerId={credentials.userId} vaultOwnerToken={credentials.vaultOwnerToken}
      offer={{ operation: "view", query: task.title, referToLast: false }} disabled={false}
      onSettled={vi.fn()} onDismiss={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Review action" }));
    expect(await screen.findByText("Gmail · Send mail")).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(resume).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await waitFor(() => expect(resume).toHaveBeenCalledExactlyOnceWith(review, approval, expect.any(AbortSignal)));
    expect(await screen.findByText(/^Latest run: Completed/)).toBeVisible();
  });

  it("reads the same terminal result in Chat that is stored against the Tasks occurrence", async () => {
    const occurrenceId = "c".repeat(32);
    const runAt = scheduledAt / 1000;
    const task = { id: taskId, title: "Next meeting prep", state: "completed", revision: 8,
      capability: ONE_TASK_TEMPLATE, repeat: "once", timezone: "UTC",
      next_run_at: runAt, authorization_expires_at: runAt + 3600,
      last_run: { id: occurrenceId, state: "completed", started_at: runAt } } as const;
    vi.mocked(PodScheduledTasksClient.prototype.status).mockResolvedValueOnce({
      available: true, code: null, authorization_limit_at: runAt + 3600,
      templates: [ONE_TASK_TEMPLATE], tasks: [task],
    });
    const readResult = vi.spyOn(PodScheduledTasksClient.prototype, "readRunResult").mockResolvedValueOnce({
      outcome: "completed", summary: "Review the project agenda.",
    });
    const change = vi.spyOn(PodScheduledTasksClient.prototype, "control");
    const onViewed = vi.fn();
    render(<ChatScheduleControlReview ownerId={credentials.userId}
      recentScheduleId={`schedule_${"d".repeat(32)}`} onViewed={onViewed}
      offer={{ operation: "view", query: task.title, referToLast: false }}
      disabled={false} onSettled={vi.fn()} onDismiss={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "View result" }));
    expect(await screen.findByText("Review the project agenda.")).toBeVisible();
    expect(onViewed).toHaveBeenNthCalledWith(1, undefined);
    expect(onViewed).toHaveBeenLastCalledWith(taskId);
    expect(readResult).toHaveBeenCalledExactlyOnceWith(task, expect.any(AbortSignal), occurrenceId);
    expect(change).not.toHaveBeenCalled();
  });

  async function openReview() {
    render(<ChatFileScheduleCard proposal={{ runAt: scheduledAt }} credentials={credentials} />);
    const choose = screen.getByRole("button", { name: "Choose file" });
    const surfaceId = choose.closest("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface");
    expect(surfaceId).toBeTruthy();
    expect(snapshotActiveA2uiBridges().surfaces.some(surface => surface.surfaceId === surfaceId)).toBe(false);
    fireEvent.click(choose);
    fireEvent.click(await screen.findByRole("button", { name: file.name }));
    const confirm = await screen.findByRole("button", { name: "Confirm schedule" });
    await waitFor(() => expect(confirm).toBeEnabled());
    return confirm;
  }

  it("stages an exact file, retries one immutable request, then links only a Pod-confirmed schedule", async () => {
    const organize = vi.spyOn(PodScheduledTasksClient.prototype, "organizeFile")
      .mockRejectedValueOnce(new Error("SCHEDULE_RESPONSE_UNCONFIRMED"))
      .mockResolvedValueOnce({ id: taskId, title: "Organize Minutes.txt", state: "scheduled", revision: 2,
        capability: FILE_ORGANIZATION_TEMPLATE, repeat: "once", timezone: "UTC", next_run_at: scheduledAt / 1000,
        authorization_expires_at: scheduledAt / 1000 + 86400, last_run: null });
    const confirm = await openReview();
    expect(organize).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    expect(await screen.findByRole("link", { name: "Check Tasks" })).toHaveAttribute("href", "/one/tasks?scheduled=1");
    expect(screen.getByLabelText("Run at")).toBeDisabled();
    expect(screen.queryByText("File organization scheduled")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry same request" }));
    expect(await screen.findByRole("link", { name: "View in Tasks" })).toHaveAttribute("href", `/one/tasks?scheduled=${taskId}`);
    expect(screen.queryByRole("button", { name: "Choose file" })).not.toBeInTheDocument();
    expect(organize.mock.calls[0]?.slice(0, 3)).toEqual(organize.mock.calls[1]?.slice(0, 3));
    expect(organize.mock.calls[0]?.[4]).toBe(organize.mock.calls[1]?.[4]);
    expect(organize.mock.calls[0]?.[0]).toMatchObject({ id: file.id, revision: 3, analysisRevision: 2 });
    expect(organize.mock.calls[0]?.[1]).toBe(scheduledAt / 1000);
  });

  it("requires a new file review if the selected revision changed", async () => {
    const organize = vi.spyOn(PodScheduledTasksClient.prototype, "organizeFile");
    mocks.entry.mockResolvedValueOnce({ ...file, revision: 4 });
    fireEvent.click(await openReview());
    expect(await screen.findByRole("alert")).toHaveTextContent("selected file or its permission changed");
    expect(organize).not.toHaveBeenCalled();
  });

  it("uses Sandbox scheduling with analysis consent even when the upload queue is unavailable", async () => {
    const client = PodScheduledTasksClient.prototype;
    vi.mocked(client.status).mockResolvedValue({
      available: true, code: null, authorization_limit_at: Math.floor(Date.now() / 1000) + 172800,
      templates: [FILE_ORGANIZATION_TEMPLATE], files_via_schedule: true, tasks: [],
    });
    mocks.settings.mockResolvedValue({ revision: 2, analysis: true, backgroundAvailable: false, excluded: [] });
    const organize = vi.spyOn(client, "organizeFile").mockResolvedValue({
      id: taskId, title: "Organize Minutes.txt", state: "scheduled", revision: 2,
      capability: FILE_ORGANIZATION_TEMPLATE, repeat: "once", timezone: "UTC",
      next_run_at: scheduledAt / 1000, authorization_expires_at: scheduledAt / 1000 + 86400,
      last_run: null,
    });
    const confirm = await openReview();
    mocks.settings.mockResolvedValueOnce({ revision: 3, analysis: false, backgroundAvailable: false, excluded: [] });
    fireEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent("selected file or its permission changed");
    expect(organize).not.toHaveBeenCalled();
  });

  it("requires an explicit end time for a recurring Files schedule", async () => {
    const confirm = await openReview();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Repeat" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "Daily" }));
    expect(screen.getByLabelText("End at")).toBeVisible();
    expect(confirm).toBeDisabled();
  });

  it("carries an explicit weekday proposal into review without approving any run", async () => {
    const proposal = readFileScheduleProposal("propose_file_schedule", {
      status: "proposal_ready", type: "files.schedule_organization", run_at: null, repeat: "weekdays",
    });
    expect(proposal).toEqual({ runAt: null, repeat: "weekdays" });
    const organize = vi.spyOn(PodScheduledTasksClient.prototype, "organizeFile");
    render(<ChatFileScheduleCard proposal={proposal!} credentials={credentials} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    fireEvent.click(await screen.findByRole("button", { name: file.name }));
    expect(await screen.findByRole("checkbox", { name: "Monday" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Saturday" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Confirm schedule" })).toBeDisabled();
    expect(organize).not.toHaveBeenCalled();
  });

  it("does not list Shared files or offer confirmation", async () => {
    mocks.hosting = "shared";
    render(<ChatFileScheduleCard proposal={{ runAt: null }} credentials={credentials} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("qualified private Pod");
    expect(mocks.list).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Confirm schedule" })).not.toBeInTheDocument();
  });

  it("keeps the proposed month-end rule and blocks confirmation on an older Pod", async () => {
    const proposal = readFileScheduleProposal("propose_file_schedule", {
      status: "proposal_ready", type: "files.schedule_organization", run_at: null,
      repeat: "monthly", monthly_rule: "last_day",
    });
    expect(proposal).toEqual({ runAt: null, repeat: "monthly", monthlyRule: "last_day" });
    const organize = vi.spyOn(PodScheduledTasksClient.prototype, "organizeFile");
    render(<ChatFileScheduleCard proposal={proposal!} credentials={credentials} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    fireEvent.click(await screen.findByRole("button", { name: file.name }));
    expect(await screen.findByText(/Month-end scheduling isn’t available/)).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Repeat" })).toHaveTextContent("Last day of each month");
    expect(screen.getByRole("button", { name: "Confirm schedule" })).toBeDisabled();
    expect(organize).not.toHaveBeenCalled();
  });

  it("dismisses the proposal as a static Tasks receipt without opening or scheduling a file", () => {
    const onSettled = vi.fn();
    const organize = vi.spyOn(PodScheduledTasksClient.prototype, "organizeFile");
    render(<ChatFileScheduleCard proposal={{ runAt: null }} credentials={credentials} onSettled={onSettled} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByText("File schedule dismissed")).toBeVisible();
    expect(screen.getByRole("link", { name: "View in Tasks" })).toHaveAttribute("href", "/one/tasks");
    expect(screen.queryByRole("button", { name: "Choose file" })).not.toBeInTheDocument();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(organize).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledOnce();
  });

  it("accepts only the typed tool result and never accepts a model-selected file", () => {
    const offer = { status: "proposal_ready", type: "files.schedule_organization", run_at: "2030-01-02T09:30:00+00:00", file_id: "untrusted" };
    expect(readFileScheduleProposal("propose_file_schedule", JSON.stringify(offer))).toEqual({ runAt: Date.parse(offer.run_at) });
    expect(readFileScheduleProposal("organize_file", offer)).toBeNull();
    expect(readFileScheduleProposal("propose_file_schedule", { ...offer, run_at: "2030-01-02T09:30:00" })).toBeNull();
  });
});
