# Worktree and Dependency Hygiene

[Development](README.md)

Parallel work needs separate checkouts, and each one can hold gigabytes of dependencies and build output. This guide keeps your disk healthy without interrupting your work or losing any of it.

## See where the space went

```bash
python3 .agents/skills/repo-operations/scripts/worktree_hygiene.py
```

The report shows free disk space, every linked worktree with its size, and folders left behind by old tasks. It never deletes anything.

| Worktree state | What to do |
| --- | --- |
| `has unique work` | Keep it, or push the work first |
| `check ignored files` | Look at the listed files. Git hides them, and removing the worktree deletes them |
| `clean and pushed` | Remove it once its task is finished and nothing is using it |
| `missing` | The folder is gone. Preview with `git worktree prune --dry-run --verbose` |

## Keep it healthy

1. **Reuse before you create.** Continue in a matching task worktree when one exists. Put new ones in `~/.local/share/hushh-task-worktrees/<task>`, not beside your main clone.
2. **Share dependencies.** When the lockfile matches your main checkout, link its `node_modules` and `.venv` instead of installing again.
3. **Remove a worktree when its task ends.** Unlink shared dependencies first, then run `git worktree remove <path>` without `--force`.
4. **Treat low disk as advice.** Below 30 GB, check what is large. Below 15 GB, avoid new dependency copies and clean up safely. Neither one stops your work.

<details>
<summary><strong>For coding agents: check, exit codes and removal rules</strong></summary>

- Run the script with `--check` before creating a worktree, installing dependencies or starting a heavy build. Add `--json` for structured output.
- Exit `0` means continue, including on low disk. Exit `2` means the task folder holds directories that are not Git checkouts: report them and ask before deleting. Exit `1` means the check itself failed.
- `clean and pushed` compares against your last fetch and does not prove that a worktree is idle. Follow the [resource and process lifecycle gate](../../.agents/instructions.md#project-wide-local-resource-and-process-lifecycle-gate) before removing any checkout.
- Never remove another session's worktree without its owner's approval.

</details>
