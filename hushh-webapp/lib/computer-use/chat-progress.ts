/** Private task/tool values never enter generic chat activity or diagnostics. */
export function privateToolProgressArgs(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (name === "discover_workspace_tools" || name === "read_workspace_tool") {
    return { provider: args.provider };
  }
  return [
    "start_browser_task",
    "inspect_private_connectors",
    "probe_private_connector",
    "ask_email_agent",
    "ask_documents_agent",
    "inspect_selected_drive_files",
    "read_selected_drive_search_result",
  ].includes(name)
    ? {}
    : args;
}

const BLOCKED_BROWSER_TASK_MESSAGES: Record<string, string> = {
  BROWSER_TASK_ACTIVE: "A browser session is already active.",
  BROWSER_DESTINATION_REFUSED: "That website isn’t allowed in this browser mode.",
  BROWSER_MODEL_RATE_LIMITED: "Browser AI is busy right now. Try again shortly.",
  BROWSER_DRAINING: "Agent One is restarting. Try again in a moment.",
  BROWSER_TASK_REQUEST_INVALID: "Browser request could not be prepared.",
};

export function browserTaskProgress(content: unknown, ownerId: string) {
  let result: unknown = content;
  if (typeof result === "string") {
    try {
      result = JSON.parse(result);
    } catch {
      result = null;
    }
  }
  const record =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null;
  const binding =
    record?.binding &&
    typeof record.binding === "object" &&
    !Array.isArray(record.binding)
      ? (record.binding as Record<string, unknown>)
      : null;
  const accepted =
    record?.status === "accepted" &&
    binding?.owner_id === ownerId &&
    typeof binding.task_id === "string" &&
    /^browser_[a-f0-9]{32}$/.test(binding.task_id);
  const code = typeof record?.code === "string" ? record.code : "";
  const blockedMessage =
    BLOCKED_BROWSER_TASK_MESSAGES[code] ??
    "Browser isn’t available on this Agent One yet.";
  return {
    accepted,
    taskId: accepted ? (binding.task_id as string) : undefined,
    event: {
      execution: accepted ? "server" : "blocked",
      message: accepted ? "Browser task prepared." : blockedMessage,
      raw: { protocol: "ag-ui", toolName: "start_browser_task" },
    },
  };
}
