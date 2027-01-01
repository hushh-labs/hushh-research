// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

interface Process {
  pid: number;
  parent: number;
  name: string;
  memoryBytes: number;
  processorSeconds: number;
}

const text = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 1 << 26 });

/** "1-02:03:04.5" or "03:04.5" in seconds. */
const seconds = (time: string) =>
  time.split(/[-:]/).reduceRight(
    ({ sum, unit }, part, index, all) => ({
      sum: sum + Number(part) * unit,
      unit: unit * (all.length - index === 3 ? 24 : 60),
    }),
    { sum: 0, unit: 1 },
  ).sum;

function windowsProcesses(): Process[] {
  const list = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress";
  const found = JSON.parse(text("powershell", ["-NoProfile", "-Command", list])) as Record<string, never>[];
  return found.map((one) => ({
    pid: one.ProcessId,
    parent: one.ParentProcessId,
    name: one.Name,
    memoryBytes: Number(one.WorkingSetSize),
    processorSeconds: (Number(one.KernelModeTime) + Number(one.UserModeTime)) / 1e7,
  }));
}

/** Memory that several processes share counts once here. The Mac and Windows count it in each of them. */
function linuxMemory(pid: number) {
  try {
    return Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))![1]) * 1024;
  } catch {
    return null;
  }
}

function linuxSeconds(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return (Number(stat[11]) + Number(stat[12])) / 100;
  } catch {
    return null;
  }
}

function unixProcesses(): Process[] {
  const lines = text("ps", ["-axo", "pid=,ppid=,rss=,time=,args="]).trim().split("\n");
  return lines.map((line) => {
    const [pid, parent, kilobytes, time, ...name] = line.trim().split(/\s+/);
    return {
      pid: Number(pid),
      parent: Number(parent),
      name: name.join(" "),
      memoryBytes: Number(kilobytes) * 1024,
      processorSeconds: seconds(time),
    };
  });
}

/** What the app and its model server use right now, apart. */
export function usage(pid: number) {
  const all = process.platform === "win32" ? windowsProcesses() : unixProcesses();
  const family = new Set([pid]);
  for (let size = 0; size !== family.size; ) {
    size = family.size;
    for (const one of all) if (family.has(one.parent)) family.add(one.pid);
  }
  const own = all.filter((one) => family.has(one.pid));
  const total = (list: Process[]) => ({
    memoryBytes: list.reduce((sum, one) => sum + (linuxMemory(one.pid) ?? one.memoryBytes), 0),
    processorSeconds: list.reduce((sum, one) => sum + (linuxSeconds(one.pid) ?? one.processorSeconds), 0),
  });
  const isModel = ({ name }: Process) => /llama-server/.test(name);
  return { app: total(own.filter((one) => !isModel(one))), model: total(own.filter(isModel)) };
}
