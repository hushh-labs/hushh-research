// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { containsSecretSpan } from "@/lib/pkm/secret-patterns";

import { LOCAL_FILE_NAMES, LOCAL_REPEATS } from "../../../../lib/desktop/agent";
import type { LocalCard, LocalFileName, LocalRepeat } from "../../../../lib/desktop/agent";
import type { WebSearchRecord } from "../../../../lib/desktop/web-search";
import type { Change, OpenVault } from "../vault/store";
import { card } from "./cards";
import { readLibrary, readWords, searchLibrary } from "./library";
import { localTime } from "./planner";
import { fileChange, fileId, rank, readFile, scheduleChange, taskChange, wordsOf } from "./records";
import type { Offer, Schedule, StoredMessage, Task } from "./records";
import { excerpt, oneLine } from "./text";
import { searchWeb, WebSearchError } from "./web-search";
import type { WebSearchErrorCode } from "./web-search";

export interface ToolOutcome {
  /** What the model reads. */
  result: Record<string, unknown>;
  changes?: Change[];
  card?: LocalCard;
  offers?: Record<string, Offer>;
  /** Shown under the answer, so the person sees what left the computer. */
  search?: WebSearchRecord;
}

/** What only some tools need. */
export interface ToolMeans {
  /** The way to the internet. Only web_search uses it. */
  request: typeof fetch;
  signal?: AbortSignal;
}

interface Tool {
  description: string;
  /** Shown while it runs. */
  activity: string;
  parameters: Record<string, { type: string; description: string; enum?: readonly string[] }>;
  required: string[];
  run(args: Record<string, string>, vault: OpenVault, means: ToolMeans): Promise<ToolOutcome>;
}

export const FILE_MAX = 32_000;
const SECTIONS = ["Facts", "Preferences", "Commitments"] as const;
/** One is never handed all of memory.md to rewrite: what it leaves out would be lost. */
const EDITABLE = LOCAL_FILE_NAMES.filter((name) => name !== "memory.md");
const FOUND_LINES = 30;
const SHOWN_TASKS = 20;
const SCHEDULES_MAX = 20;
/** What the model reads of a file at a time. */
const PART_CHARS = 12_000;

const refuse = (code: string, message: string): ToolOutcome => ({
  result: { status: "refused", code, message },
});
const SECRET = refuse(
  "SECRET_REFUSED",
  "This looks like a password, key or card number. Secrets are never saved to these files.",
);

const DUE_INVALID = refuse("TASK_DUE_AT_INVALID", "Write the date as 2027-01-31 or 2027-01-31T09:00.");
const DUE_PAST = refuse(
  "TASK_DUE_AT_PAST",
  "That time has already passed. Nothing was changed. Ask for a later time.",
);
const NO_SEARCH: Record<WebSearchErrorCode, string> = {
  off: "Nothing was searched. Web search is off. Tell the person they can turn it on under Search and voice in the menu.",
  key_refused: "The search service refused the person's key. They can change it under Search and voice in the menu.",
  limit_reached: "The search service has reached its limit for now.",
  offline: "The search service can't be reached. The computer may be offline.",
  failed: "The search service had a problem.",
};

/** A failed search is no reason to refuse a question the model can answer. */
const WITHOUT_SEARCH =
  "There are no results, so name no source. If you know the answer, give it. If it needs fresh facts, say you couldn't look them up.";

/** The names and arguments match the cloud agent's tools in consent-protocol where one exists. */
export const TOOLS: Record<string, Tool> = {
  read_core_file: {
    description: "Read one of the person's four files in full, or only its lines about something.",
    activity: "Reading your files",
    parameters: {
      name: { type: "string", description: "The file.", enum: LOCAL_FILE_NAMES },
      query: { type: "string", description: "Words to look for. Leave out for the whole file." },
    },
    required: ["name"],
    async run({ name, query = "" }, vault) {
      if (!isFileName(name)) return refuse("CORE_FILE_UNKNOWN", "There is no such file.");
      const { text } = await readFile(vault, name);
      if (query.trim()) {
        const lines = rank(text.split("\n"), query).slice(0, FOUND_LINES).map(({ line }) => line);
        if (lines.length) return { result: { status: "ok", file_name: name, lines } };
        const message = "No line has these words. Try other words, or leave out query for the whole file.";
        return { result: { status: "not_found", file_name: name, message } };
      }
      return { result: { status: text ? "ok" : "empty", file_name: name, content: text } };
    },
  },

  add_to_memory: {
    description:
      "Save one lasting detail to memory.md. Use it when the person asks to remember something.",
    activity: "Saving to memory",
    parameters: {
      memory_text: {
        type: "string",
        description: "The detail, as one short sentence. Keep who it is about, such as \"My brother Leo\".",
      },
      section: { type: "string", description: "Where it belongs.", enum: SECTIONS },
    },
    required: ["memory_text"],
    async run({ memory_text, section }, vault) {
      const detail = oneLine(memory_text, 500);
      if (!detail) return refuse("MEMORY_TEXT_REQUIRED", "Say what to remember.");
      if (containsSecretSpan(detail)) return SECRET;
      const file = await readFile(vault, "memory.md");
      const saved = file.text.split("\n").map((line) => line.replace(/^[-*] /, "").trim().toLowerCase());
      if (saved.includes(detail.toLowerCase()))
        return { result: { status: "already_saved", memory_text: detail } };
      const text = addUnder(file.text, SECTIONS.find((name) => name === section) ?? "Facts", detail);
      if (text.length > FILE_MAX) return refuse("CORE_FILE_FULL", "memory.md is full.");
      return {
        result: { status: "saved", memory_text: detail },
        changes: [fileChange(file, text)],
        ...undoable("Saved to memory", detail, `memory.undo:${file.version}`, {
          changes: [],
          edit: { name: "memory.md", from: `- ${detail}\n`, to: "" },
        }),
      };
    },
  },

  forget_memory: {
    description: "Remove one saved detail from memory.md.",
    activity: "Updating memory",
    parameters: {
      memory_text: { type: "string", description: "Words that appear in the saved detail." },
    },
    required: ["memory_text"],
    async run({ memory_text }, vault) {
      const wanted = oneLine(memory_text, 500).toLowerCase();
      if (!wanted) return refuse("MEMORY_TEXT_REQUIRED", "Say what to forget.");
      const file = await readFile(vault, "memory.md");
      const lines = file.text.split("\n");
      const found = lines.filter((line) => /^[-*] /.test(line) && line.toLowerCase().includes(wanted));
      if (!found.length) {
        const details = lines.filter((line) => /^[-*] /.test(line));
        const closest = rank(details, wanted).slice(0, 5).map(({ line }) => line);
        return { result: { status: "not_found", message: "Nothing was removed.", closest } };
      }
      if (found.length > 1) return { result: { status: "which_one", matches: found.slice(0, 10) } };
      const rest = lines.filter((line) => line !== found[0]).join("\n");
      const detail = found[0].slice(2);
      const version = file.version + 1;
      return {
        result: { status: "removed", memory_text: detail },
        changes: [fileChange(file, rest)],
        ...undoable("Removed from memory", detail, `memory.undo:${file.version}`, {
          expects: { id: fileId(file.name), version },
          changes: [fileChange({ ...file, version }, file.text)],
        }),
      };
    },
  },

  propose_core_file_edit: {
    description:
      "Prepare a new version of identity.md, soul.md or style.md. A card asks the person before anything changes. For memory.md use add_to_memory and forget_memory.",
    activity: "Preparing the change",
    parameters: {
      name: { type: "string", description: "The file.", enum: EDITABLE },
      content: { type: "string", description: "The whole new text of the file." },
      summary: { type: "string", description: "The change in a few words." },
    },
    required: ["name", "content", "summary"],
    async run({ name, content, summary }, vault) {
      if (!isFileName(name)) return refuse("CORE_FILE_UNKNOWN", "There is no such file.");
      if (name === "memory.md")
        return refuse("CORE_FILE_MEMORY", "Use add_to_memory and forget_memory for memory.md.");
      const text = content.trim();
      if (!text || text.length > FILE_MAX)
        return refuse("CORE_FILE_CONTENT_INVALID", "The text is empty or too long.");
      if (containsSecretSpan(text)) return SECRET;
      const file = await readFile(vault, name);
      const about = oneLine(summary, 240);
      const settled = (title: string, role?: "success") => card({ title, text: about, role });
      const [yes, no] = [`corefile.confirm:${file.version}`, `corefile.dismiss:${file.version}`];
      return {
        result: { status: "waiting_for_the_person", file_name: name, applied: false },
        card: card({
          title: `Update ${name}?`,
          text: about,
          body: [{ component: "TextBlock", text: text.slice(0, 1_500), emphasis: "muted" }],
          actions: [
            { label: "Not now", intent: no, variant: "outline" },
            { label: "Update", intent: yes, variant: "primary" },
          ],
        }),
        offers: {
          [yes]: {
            expects: { id: fileId(name), version: file.version },
            changes: [fileChange(file, text)],
            then: settled(`${name} updated`, "success"),
          },
          [no]: { changes: [], then: settled(`${name} not changed`) },
        },
      };
    },
  },

  search_chats: {
    description: "Find words in the person's earlier chats on this computer.",
    activity: "Searching your chats",
    parameters: { query: { type: "string", description: "The words to find." } },
    required: ["query"],
    async run({ query }, vault) {
      const wanted = oneLine(query, 128).toLowerCase();
      if (!wanted) return { result: { status: "ok", results: [] } };
      const messages = await vault.list<StoredMessage>("message");
      const words = wordsOf(wanted);
      const has = (text: string) => words.filter((word) => text.toLowerCase().includes(word)).length;
      const results = messages
        .filter(({ status }) => status !== "running")
        .map((message) => ({ message, found: has(message.text) }))
        .filter(({ found }) => found > 0)
        .sort((a, b) => a.found - b.found)
        .map(({ message }) => message)
        .slice(-5)
        .reverse()
        .map(({ role, text, createdAt }) => ({
          from: role === "user" ? "the person" : "you",
          when: createdAt,
          text: excerpt(text, words.find((word) => text.toLowerCase().includes(word))!),
        }));
      return { result: { status: "ok", results } };
    },
  },

  search_files: {
    description:
      "Find the person's own files, such as documents and notes they saved in Files. Looks at names and at the words inside.",
    activity: "Searching your files",
    parameters: {
      query: { type: "string", description: "A few words to find. Leave out to see the newest files." },
    },
    required: [],
    async run({ query = "" }, vault) {
      const files = (await readLibrary(vault)).filter(({ item }) => item.kind === "file");
      const found = query.trim()
        ? await searchLibrary(vault, query)
        : files.sort((a, b) => b.item.updatedAt - a.item.updatedAt).map((file) => ({ ...file, excerpt: "" }));
      const results = found.slice(0, 8).map(({ item, folder, excerpt: words }) => ({
        name: item.name,
        folder: folder || null,
        ...(words && { text: words }),
        ...(!item.readable && { note: "One can't read inside this file." }),
      }));
      return { result: { status: "ok", files_in_total: files.length, results } };
    },
  },

  read_file: {
    description: "Read one of the person's own files. Use the exact name from search_files.",
    activity: "Reading a file",
    parameters: {
      name: { type: "string", description: "The file's name." },
      part: { type: "string", description: "2 for the second part of a long file, and so on." },
    },
    required: ["name"],
    async run({ name, part = "1" }, vault) {
      const wanted = oneLine(name, 200).toLowerCase();
      const files = (await readLibrary(vault)).filter(({ item }) => item.kind === "file");
      const whole = ({ item, folder }: (typeof files)[number]) =>
        `${folder ? `${folder}/` : ""}${item.name}`.toLowerCase();
      const exact = files.filter((file) => whole(file) === wanted);
      const found = exact.length ? exact : files.filter(({ item }) => item.name.toLowerCase() === wanted);
      if (!found.length) return { result: { status: "not_found", message: "Use search_files to find the exact name." } };
      if (found.length > 1)
        return { result: { status: "which_one", matches: found.slice(0, 10).map(({ item, folder }) => `${folder}/${item.name}`) } };
      const [{ item }] = found;
      if (!item.readable)
        return { result: { status: "unreadable", message: "There are no words to read in this file." } };
      const text = await readWords(vault, item.id);
      const parts = Math.ceil(text.length / PART_CHARS);
      const at = Math.min(Math.max(Math.trunc(Number(part)) || 1, 1), parts);
      return {
        result: {
          status: "ok",
          name: item.name,
          part: at,
          parts,
          content: text.slice((at - 1) * PART_CHARS, at * PART_CHARS),
        },
      };
    },
  },

  web_search: {
    description:
      "Search the web for fresh facts, such as news, prices and opening hours, and for facts you don't know. Only the query leaves the computer, so never put private details about the person in it.",
    activity: "Searching the web",
    parameters: { query: { type: "string", description: "A few plain search words." } },
    required: ["query"],
    async run({ query }, vault, { request, signal }) {
      const words = oneLine(query, 200);
      if (containsSecretSpan(words))
        return refuse("SECRET_REFUSED", "Passwords, keys and card numbers are never sent to a search.");
      try {
        const { service, results } = await searchWeb(vault, words, request, signal);
        return {
          result: { status: results.length ? "ok" : "nothing_found", query: words, results },
          search: { service, query: words, results: results.map(({ title, url }) => ({ title, url })) },
        };
      } catch (error) {
        if (!(error instanceof WebSearchError)) throw error;
        return refuse(`WEB_SEARCH_${error.code.toUpperCase()}`, `${NO_SEARCH[error.code]} ${WITHOUT_SEARCH}`);
      }
    },
  },

  list_tasks: {
    description: "Show the person's tasks.",
    activity: "Reading your tasks",
    parameters: {
      status: { type: "string", description: "Which ones.", enum: ["open", "completed", "all"] },
    },
    required: [],
    async run({ status = "open" }, vault) {
      const tasks = (await vault.list<Task>("task"))
        .filter(({ completed }) => status === "all" || completed === (status === "completed"))
        .sort((a, b) => (a.dueAt || "9999").localeCompare(b.dueAt || "9999"));
      const shown = tasks.slice(0, SHOWN_TASKS);
      const late = ({ dueAt, completed }: Task) => !completed && isPast(dueAt);
      return {
        result: {
          status: "ok",
          count: tasks.length,
          tasks: shown.map((task) => ({ ...taskForModel(task), overdue: late(task) })),
          ...(shown.length && { note: "The person sees these tasks on a card. Don't list them again." }),
        },
        card: shown.length
          ? card({
              title: status === "completed" ? "Completed tasks" : "Your tasks",
              body: [
                {
                  component: "DataTable",
                  label: "Tasks",
                  columns: ["Task", "Due"],
                  rows: shown.map((task) => [
                    task.title,
                    `${dueLabel(task.dueAt) || "No date"}${late(task) ? ", overdue" : ""}`,
                  ]),
                },
              ],
            })
          : undefined,
      };
    },
  },

  create_task: {
    description:
      "Add a task or a reminder to the person's list. With a time in due_at, One reminds them then. Use it whenever they ask to be reminded once.",
    activity: "Adding the task",
    parameters: {
      title: { type: "string", description: "The task in a few words." },
      due_at: {
        type: "string",
        description: "When it is due, as 2027-01-31 or 2027-01-31T09:00. Leave out if not said.",
      },
    },
    required: ["title"],
    async run({ title, due_at = "" }, vault) {
      const clean = oneLine(title, 200);
      if (!clean) return refuse("TASK_TITLE_REQUIRED", "Give the task a short title.");
      if (containsSecretSpan(clean)) return SECRET;
      const given = plainDay(due_at);
      if (!given && NAMED_DAY.test(clean))
        return refuse(
          "TASK_DUE_AT_MISSING",
          "Nothing was saved. The title names a day. Call create_task again with that day in due_at and without it in the title. If it is not the due date, send none as due_at.",
        );
      const dueAt = given === "none" ? "" : given;
      if (dueAt && !isDue(dueAt)) return DUE_INVALID;
      const same = (await vault.list<Task>("task")).find(
        (task) => !task.completed && task.title === clean && task.dueAt === dueAt,
      );
      if (same) return { result: { status: "already_saved", task: taskForModel(same) } };
      const id = `task:${crypto.randomUUID()}`;
      const task: Task = { id, title: clean, dueAt, completed: false, version: 1 };
      return changeTask(task, { id, remove: true }, "Task added");
    },
  },

  complete_task: {
    description: "Mark a task as done, or open it again.",
    activity: "Updating the task",
    parameters: {
      title: { type: "string", description: "Words from the task's title." },
      completed: { type: "string", description: "false opens it again.", enum: ["true", "false"] },
    },
    required: ["title"],
    async run({ title, completed = "true" }, vault) {
      const done = completed !== "false";
      const open = (await vault.list<Task>("task")).filter((task) => task.completed !== done);
      const before = theTask(open, title);
      if ("result" in before) return before;
      const task = { ...before, completed: done, version: before.version + 1 };
      const back = taskChange({ ...before, version: before.version + 2 });
      return changeTask(task, back, done ? "Task done" : "Task open again");
    },
  },

  reschedule_task: {
    description: "Move an open task to another day or time, or give it a new title.",
    activity: "Updating the task",
    parameters: {
      title: { type: "string", description: "Words from the task's title now." },
      due_at: {
        type: "string",
        description: "When it is due from now on, as 2027-01-31 or 2027-01-31T09:00. none removes the date. Leave out to keep it.",
      },
      new_title: { type: "string", description: "The new title. Leave out to keep it." },
    },
    required: ["title"],
    async run({ title, due_at = "", new_title = "" }, vault) {
      const open = (await vault.list<Task>("task")).filter(({ completed }) => !completed);
      const before = theTask(open, title);
      if ("result" in before) return before;
      const given = plainDay(due_at);
      if (given && given !== "none" && !isDue(given)) return DUE_INVALID;
      const clean = oneLine(new_title, 200) || before.title;
      if (containsSecretSpan(clean)) return SECRET;
      const dueAt = given === "none" ? "" : given || before.dueAt;
      if (dueAt !== before.dueAt && isPast(dueAt)) return DUE_PAST;
      if (dueAt === before.dueAt && clean === before.title)
        return refuse("TASK_UNCHANGED", "Nothing was changed. Give a new due_at or new_title.");
      const task: Task = { ...before, title: clean, dueAt, reminded: false, version: before.version + 1 };
      const back = taskChange({ ...before, version: before.version + 2 });
      return changeTask(task, back, "Task changed");
    },
  },

  schedule_prompt: {
    description:
      "Have One write something by itself later, once or repeatedly, such as a morning summary of open tasks. One can't act outside this app. Never for a single reminder: use create_task with due_at.",
    activity: "Scheduling it",
    parameters: {
      title: { type: "string", description: "A few words." },
      prompt: { type: "string", description: "What One should do then, as the person would ask it." },
      first_run_at: { type: "string", description: "The very next time that fits, as 2027-01-31T09:00. Don't skip holidays." },
      repeat: { type: "string", description: "How often.", enum: LOCAL_REPEATS },
    },
    required: ["title", "prompt", "first_run_at"],
    async run({ title, prompt, first_run_at, repeat = "once" }, vault) {
      const at = first_run_at.trim();
      if (!at.includes("T") || !isDue(at) || new Date(at) <= new Date())
        return refuse("SCHEDULE_TIME_INVALID", "Give a time in the future, as 2027-01-31T09:00.");
      if (!(LOCAL_REPEATS as readonly string[]).includes(repeat))
        return refuse("SCHEDULE_REPEAT_INVALID", `Use one of: ${LOCAL_REPEATS.join(", ")}.`);
      if (repeat === "once" && /\bremind(er)?\b/i.test(`${title} ${prompt}`))
        return refuse(
          "SCHEDULE_IS_A_REMINDER",
          `Nothing was saved. Call create_task with due_at ${localTime(new Date(at))} and what to be reminded of as the title.`,
        );
      if (containsSecretSpan(`${title} ${prompt}`)) return SECRET;
      if ((await vault.list("schedule")).length >= SCHEDULES_MAX)
        return refuse("SCHEDULES_FULL", `There are already ${SCHEDULES_MAX} scheduled prompts.`);
      const id = `schedule:${crypto.randomUUID()}`;
      const schedule: Schedule = {
        id,
        title: oneLine(title, 100),
        prompt: prompt.trim().slice(0, 2_000),
        repeat: repeat as LocalRepeat,
        nextAt: localTime(new Date(at)),
        version: 1,
      };
      return {
        result: {
          status: "saved",
          next_run_at: schedule.nextAt,
          note: "It runs only while One is open and unlocked. A missed run happens at the next unlock.",
        },
        changes: [scheduleChange(schedule)],
        ...undoable("Scheduled", scheduleLabel(schedule), `schedule.undo:${id}`, {
          expects: { id, version: 1 },
          changes: [{ id, remove: true }],
        }),
      };
    },
  },

  cancel_schedule: {
    description: "Stop a scheduled prompt.",
    activity: "Cancelling it",
    parameters: {
      title: { type: "string", description: "Words from its title. Leave out to see all." },
    },
    required: [],
    async run({ title = "" }, vault) {
      const wanted = oneLine(title, 100).toLowerCase();
      const all = await vault.list<Schedule>("schedule");
      const found = all.filter((schedule) => wanted && schedule.title.toLowerCase().includes(wanted));
      if (found.length !== 1)
        return {
          result: {
            status: found.length ? "which_one" : "not_found",
            scheduled: (found.length ? found : all).map(scheduleLabel),
          },
        };
      const [schedule] = found;
      return {
        result: { status: "cancelled", title: schedule.title },
        changes: [{ id: schedule.id, remove: true }],
        ...undoable("Cancelled", scheduleLabel(schedule), `schedule.restore:${schedule.id}`, {
          changes: [scheduleChange(schedule)],
        }),
      };
    },
  },
};

/** In the shape the model server expects. Always the same text, so the model can reuse it. */
const TOOL_LIST = Object.entries(TOOLS).map(([name, tool]) => ({
  type: "function",
  function: {
    name,
    description: tool.description,
    parameters: { type: "object", properties: tool.parameters, required: tool.required },
  },
}));

/** The model gets web_search only while it is on. */
export const toolList = (webSearch: boolean) =>
  webSearch ? TOOL_LIST : TOOL_LIST.filter(({ function: { name } }) => name !== "web_search");

/** Runs one call from the model. Models write the arguments, so nothing in them is trusted. */
export async function runTool(
  name: string,
  argumentsJson: string,
  vault: OpenVault,
  means: ToolMeans = { request: fetch },
): Promise<ToolOutcome> {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!tool) return refuse("TOOL_UNKNOWN", "There is no such tool.");
  let given: unknown;
  try {
    given = JSON.parse(argumentsJson || "{}");
  } catch {
    return refuse("ARGUMENTS_INVALID", "The arguments were not valid JSON.");
  }
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(given ?? {})) {
    if (key in tool.parameters && value !== null && value !== undefined) args[key] = String(value);
  }
  const missing = tool.required.filter((key) => !args[key]?.trim());
  if (missing.length) return refuse("ARGUMENTS_MISSING", `Missing: ${missing.join(", ")}.`);
  return tool.run(args, vault, means);
}

/** The one task that is meant, or what to tell the model. */
function theTask(tasks: Task[], title: string): Task | ToolOutcome {
  const wanted = oneLine(title, 200).toLowerCase();
  const found = tasks.filter((task) => wanted && task.title.toLowerCase().includes(wanted));
  const exact = found.filter((task) => task.title.toLowerCase() === wanted);
  const matches = exact.length === 1 ? exact : found;
  if (matches.length === 1) return matches[0];
  if (matches.length)
    return { result: { status: "which_one", matches: matches.slice(0, 10).map(taskForModel) } };
  return {
    result: {
      status: "not_found",
      message: "Nothing was changed. If one of these is meant, call the tool again with its exact title.",
      titles: tasks.slice(0, 20).map((task) => task.title),
    },
  };
}

function changeTask(task: Task, back: Change, title: string): ToolOutcome {
  const due = dueLabel(task.dueAt);
  return {
    result: { status: "saved", task: taskForModel(task) },
    changes: [taskChange(task)],
    ...undoable(title, due ? `${task.title}, due ${due}` : task.title, `tasks.undo:${task.id}.${task.version}`, {
      expects: { id: task.id, version: task.version },
      changes: [back],
    }),
  };
}

function undoable(title: string, detail: string, intent: string, undo: Omit<Offer, "then">) {
  return {
    card: card({
      title,
      text: detail,
      role: "success",
      actions: [{ label: "Undo", intent, variant: "ghost" }],
    }),
    offers: { [intent]: { ...undo, then: card({ title: "Undone", text: detail }) } },
  };
}

function addUnder(text: string, section: string, detail: string) {
  const heading = `## ${section}`;
  const lines = (text.trim() || "# Memory").split("\n");
  const at = lines.findIndex((line) => line.trim() === heading);
  if (at < 0) return [...lines, "", heading, `- ${detail}`, ""].join("\n");
  const next = lines.findIndex((line, index) => index > at && /^#{1,2} /.test(line));
  let end = next < 0 ? lines.length : next;
  while (end > at + 1 && !lines[end - 1].trim()) end -= 1;
  const rest = lines.slice(end);
  return [...lines.slice(0, end), `- ${detail}`, ...(rest.length ? rest : [""])].join("\n");
}

const isFileName = (name: string): name is LocalFileName =>
  (LOCAL_FILE_NAMES as readonly string[]).includes(name);

/** Models like to add midnight to a plain day. */
const plainDay = (due: string) => due.trim().replace(/T00:00(:00)?$/, "");

/** A small model sometimes leaves the day in the title, and then nothing would remind. */
const NAMED_DAY = /\b(today|tonight|tomorrow|(mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;
const DUE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;

/** A real day and time. JavaScript would turn February 30 into March 2. */
function isDue(due: string) {
  if (!DUE.test(due)) return false;
  const day = new Date(`${due.slice(0, 10)}T00:00:00Z`);
  return (
    !Number.isNaN(day.getTime()) &&
    day.toISOString().startsWith(due.slice(0, 10)) &&
    !Number.isNaN(new Date(due).getTime())
  );
}

/** A day without a time lasts until it ends. */
const isPast = (due: string) => due !== "" && due < localTime(new Date()).slice(0, due.length);

function dueLabel(due: string) {
  if (!due) return "";
  const timed = due.includes("T");
  return new Date(timed ? due : `${due}T12:00`).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(timed && { hour: "numeric", minute: "2-digit" }),
  });
}

const scheduleLabel = ({ title, repeat, nextAt }: Schedule) =>
  `${title}, ${repeat === "once" ? "" : `${repeat} from `}${dueLabel(nextAt)}`;

const taskForModel = ({ title, dueAt, completed }: Task) => ({
  title,
  due_at: dueAt || null,
  completed,
});
