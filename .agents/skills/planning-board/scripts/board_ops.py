#!/usr/bin/env python3
"""Helper for Hussh Action Items (Project 79) and historical Project 73 GitHub board operations."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from collections import Counter
from typing import Any

OWNER = "hushh-labs"
# Defaults to Hussh Action Items (#79). Project 73 (Hushh Engineering Core) is
# archived and retained only as an explicit historical profile (--board engineering-core).
PROJECT_NUMBER = int(os.environ.get("HUSSH_BOARD_PROJECT_NUMBER", "79"))
PROJECT_TITLE = os.environ.get("HUSSH_BOARD_PROJECT_TITLE", "Hussh Action Items")
DEFAULT_REPO = "hushh-labs/hushh-research"

# Board profiles. Only identity + the safe creation status live here; every
# field interaction resolves against the live field catalog at run time, so a
# board's own schema (Sprint vs none, Target date vs Target Fix Date, Hierarchy
# vs Lead/Owner/Severity) is honored without further hardcoding.
BOARD_PROFILES: dict[str, dict[str, Any]] = {
    "action-items": {
        "number": 79,
        "title": "Hussh Action Items",
        "default_status": "Inbox",
    },
    "engineering-core": {
        "number": 73,
        "title": "Hushh Engineering Core",
        "default_status": "In progress",
    },
}
DEFAULT_BOARD = "action-items"
PROJECT_NUMBER = BOARD_PROFILES[DEFAULT_BOARD]["number"]
PROJECT_TITLE = BOARD_PROFILES[DEFAULT_BOARD]["title"]
DEFAULT_STATUS = BOARD_PROFILES[DEFAULT_BOARD]["default_status"]


def apply_board_profile(name: str) -> None:
    global PROJECT_NUMBER, PROJECT_TITLE, DEFAULT_STATUS
    profile = BOARD_PROFILES.get(name)
    if not profile:
        raise BoardOpsError(
            f"unknown board profile: {name} (expected one of {sorted(BOARD_PROFILES)})"
        )
    PROJECT_NUMBER = profile["number"]
    PROJECT_TITLE = profile["title"]
    DEFAULT_STATUS = profile["default_status"]
ASSIGNEE_HIERARCHY_DEFAULTS = {
    "kushaltrivedi5": "Kushal",
    "RGlodAkshat": "Akshat",
    "DamriaNeelesh": "Neelesh",
    "ankitkumarsingh1702": "Ankit",
    "Jhumma-hushh": "Jhumma",
    "Akash-292": "Akash",
    "Mrnaveen00": "Naveen",
    "azfx": "Abdul",
    "Han9128": "Hannan",
    "rajayushkgp": "Ayush",
    "ankitmitra101": "Ankit Mitra",
}


class BoardOpsError(RuntimeError):
    pass


def run_gh(args: list[str], *, input_text: str | None = None) -> str:
    retries = 3
    delay = 1
    for attempt in range(retries):
        try:
            proc = subprocess.run(
                ["gh", *args],
                input=input_text,
                text=True,
                capture_output=True,
                check=False,
                timeout=25,
            )
            if proc.returncode == 0:
                return proc.stdout
            err_msg = proc.stderr.strip() or proc.stdout.strip() or "gh command failed"
            if attempt < retries - 1 and any(k in err_msg.lower() for k in ["connection reset", "timeout", "peer", "reset by peer", "failed to connect", "api.github.com"]):
                time.sleep(delay)
                delay *= 2
                continue
            raise BoardOpsError(err_msg)
        except subprocess.TimeoutExpired as exc:
            if attempt < retries - 1:
                time.sleep(delay)
                delay *= 2
                continue
            raise BoardOpsError("gh command timed out after 25 seconds") from exc
        except Exception as exc:
            if attempt < retries - 1:
                time.sleep(delay)
                delay *= 2
                continue
            raise exc


def run_gh_json(args: list[str], *, input_text: str | None = None) -> Any:
    output = run_gh(args, input_text=input_text)
    try:
        return json.loads(output)
    except json.JSONDecodeError as exc:
        raise BoardOpsError(f"invalid JSON from gh: {exc}") from exc


def graphql(query: str) -> Any:
    return run_gh_json(["api", "graphql", "-f", f"query={query}"])


def parse_labels(raw: str | None) -> list[str] | None:
    if raw is None:
        return None
    labels = [label.strip() for label in raw.split(",") if label.strip()]
    deduped: list[str] = []
    seen: set[str] = set()
    for label in labels:
        normalized = label.lower()
        if normalized in seen:
            continue
        seen.add(normalized)
        deduped.append(label)
    return deduped


def today_iso() -> str:
    return dt.date.today().isoformat()


def next_day_iso() -> str:
    return (dt.date.today() + dt.timedelta(days=1)).isoformat()


_project_id_cache = None
def get_project_id() -> str:
    global _project_id_cache
    if _project_id_cache is not None:
        return _project_id_cache
    data = graphql(
        f'query {{ organization(login:"{OWNER}") {{ projectV2(number:{PROJECT_NUMBER}) {{ id title }} }} }}'
    )
    project = data["data"]["organization"]["projectV2"]
    if not project or project["title"] != PROJECT_TITLE:
        raise BoardOpsError(f"failed to resolve project: {PROJECT_TITLE}")
    _project_id_cache = project["id"]
    return _project_id_cache


_field_catalog_cache = None
def get_field_catalog() -> dict[str, Any]:
    global _field_catalog_cache
    if _field_catalog_cache is not None:
        return _field_catalog_cache
    data = run_gh_json(
        ["project", "field-list", str(PROJECT_NUMBER), "--owner", OWNER, "--format", "json"]
    )
    _field_catalog_cache = {field["name"]: field for field in data["fields"]}
    return _field_catalog_cache


_current_sprint_cache = None
def get_current_sprint_iteration_id() -> tuple[str, str]:
    global _current_sprint_cache
    if _current_sprint_cache is not None:
        return _current_sprint_cache
    data = graphql(
        f'''
        query {{
          organization(login:"{OWNER}") {{
            projectV2(number:{PROJECT_NUMBER}) {{
              fields(first:30) {{
                nodes {{
                  ... on ProjectV2IterationField {{
                    name
                    configuration {{
                      iterations {{ id title startDate duration }}
                    }}
                  }}
                }}
              }}
            }}
          }}
        }}
        '''
    )
    nodes = data["data"]["organization"]["projectV2"]["fields"]["nodes"]
    for node in nodes:
        if node.get("name") == "Sprint":
            iterations = node["configuration"]["iterations"]
            if not iterations:
                raise BoardOpsError("no open sprint iteration found")
            current = iterations[0]
            _current_sprint_cache = (current["id"], current["title"])
            return _current_sprint_cache
    raise BoardOpsError("Sprint field not found")


def get_issue_node_id(repo: str, issue_number: int) -> str:
    owner, name = repo.split("/", 1)
    data = graphql(
        f'''
        query {{
          repository(owner:"{owner}", name:"{name}") {{
            issueOrPullRequest(number:{issue_number}) {{
              ... on Issue {{ id }}
              ... on PullRequest {{ id }}
            }}
          }}
        }}
        '''
    )
    repo_data = data["data"]["repository"]
    node_id = repo_data.get("issueOrPullRequest")
    if not node_id:
        raise BoardOpsError(f"issue/PR #{issue_number} not found in {repo}")
    return node_id["id"]


CACHE_FILE = os.path.expanduser("~/.hermes/scripts/.board_issue_cache.json")
_issue_json_cache = {}
_cache_loaded = False


def _load_cache():
    global _issue_json_cache, _cache_loaded
    if _cache_loaded:
        return
    _cache_loaded = True
    if os.path.exists(CACHE_FILE):
        try:
            with open(CACHE_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            now = time.time()
            for k, v in data.items():
                cached_at = v.get("cached_at", 0)
                is_closed = v.get("payload", {}).get("state") == "CLOSED"
                if is_closed or (now - cached_at < 43200):
                    parts = k.split("|", 1)
                    if len(parts) == 2:
                        _issue_json_cache[(parts[0], int(parts[1]))] = v["payload"]
        except Exception:
            pass


def _save_cache():
    try:
        os.makedirs(os.path.dirname(CACHE_FILE), exist_ok=True)
        data = {}
        now = time.time()
        for k, v in _issue_json_cache.items():
            key_str = f"{k[0]}|{k[1]}"
            data[key_str] = {
                "cached_at": now,
                "payload": v
            }
        with open(CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
    except Exception:
        pass


def get_issue_json(repo: str, issue_number: int) -> Any:
    _load_cache()
    key = (repo, issue_number)
    if key in _issue_json_cache:
        return _issue_json_cache[key]
    try:
        payload = run_gh_json(
            [
                "issue",
                "view",
                str(issue_number),
                "--repo",
                repo,
                "--json",
                "number,title,url,state,labels,assignees,projectItems,createdAt",
            ]
        )
    except BoardOpsError as exc:
        if "Could not resolve to an Issue" in str(exc):
            payload = run_gh_json(
                [
                    "pr",
                    "view",
                    str(issue_number),
                    "--repo",
                    repo,
                    "--json",
                    "number,title,url,state,labels,assignees,projectItems,createdAt",
                ]
            )
        else:
            raise
    payload["displayTitle"] = f'#{payload["number"]} {payload["title"]}'
    payload["labelNames"] = [label["name"] for label in payload.get("labels", [])]
    _issue_json_cache[key] = payload
    _save_cache()
    return payload


def get_project_item_id_for_issue(repo: str, issue_number: int) -> str | None:
    owner, name = repo.split("/", 1)
    data = graphql(
        f'''
        query {{
          repository(owner:"{owner}", name:"{name}") {{
            issueOrPullRequest(number:{issue_number}) {{
              ... on Issue {{
                projectItems(first:20) {{
                  nodes {{
                    id
                    project {{ title }}
                  }}
                }}
              }}
              ... on PullRequest {{
                projectItems(first:20) {{
                  nodes {{
                    id
                    project {{ title }}
                  }}
                }}
              }}
            }}
          }}
        }}
        '''
    )
    repo_data = data["data"]["repository"]
    issue = repo_data.get("issueOrPullRequest")
    if not issue:
        raise BoardOpsError(f"issue/PR #{issue_number} not found in {repo}")
    for item in issue["projectItems"]["nodes"]:
        if item["project"]["title"] == PROJECT_TITLE:
            return item["id"]
    return None


def ensure_issue_on_project(repo: str, issue_number: int) -> str:
    item_id = get_project_item_id_for_issue(repo, issue_number)
    if item_id:
        return item_id

    issue = get_issue_json(repo, issue_number)
    run_gh(
        [
            "project",
            "item-add",
            str(PROJECT_NUMBER),
            "--owner",
            OWNER,
            "--url",
            issue["url"],
        ]
    )
    item_id = get_project_item_id_for_issue(repo, issue_number)
    if item_id:
        return item_id
    raise BoardOpsError("issue added to project but project item could not be resolved")


def set_project_field(
    *,
    item_id: str,
    project_id: str,
    field_id: str,
    single_select_option_id: str | None = None,
    date: str | None = None,
    iteration_id: str | None = None,
) -> None:
    cmd = ["project", "item-edit", "--id", item_id, "--project-id", project_id, "--field-id", field_id]
    if single_select_option_id:
        cmd += ["--single-select-option-id", single_select_option_id]
    elif date:
        cmd += ["--date", date]
    elif iteration_id:
        cmd += ["--iteration-id", iteration_id]
    else:
        raise BoardOpsError("field edit requires a value")
    run_gh(cmd)


def delete_project_item(item_id: str) -> None:
    run_gh(["project", "item-delete", str(PROJECT_NUMBER), "--owner", OWNER, "--id", item_id])


def sync_issue_labels(*, repo: str, issue_number: int, labels: list[str]) -> None:
    issue = get_issue_json(repo, issue_number)
    current = {label["name"] for label in issue.get("labels", [])}
    desired = set(labels)

    to_add = sorted(desired - current)
    to_remove = sorted(current - desired)

    if to_add:
        run_gh(
            [
                "issue",
                "edit",
                str(issue_number),
                "--repo",
                repo,
                "--add-label",
                ",".join(to_add),
            ]
        )
    if to_remove:
        run_gh(
            [
                "issue",
                "edit",
                str(issue_number),
                "--repo",
                repo,
                "--remove-label",
                ",".join(to_remove),
            ]
        )


def hierarchy_for_assignee(assignee: str | None) -> str | None:
    if not assignee:
        return None
    return ASSIGNEE_HIERARCHY_DEFAULTS.get(assignee)


def set_single_select_by_name(
    *,
    fields: dict[str, Any],
    item_id: str,
    project_id: str,
    field_name: str,
    option_name: str,
) -> None:
    field = fields[field_name]
    options = {opt["name"]: opt["id"] for opt in field["options"]}
    if option_name not in options:
        raise BoardOpsError(f"unknown {field_name} option: {option_name}")
    set_project_field(
        item_id=item_id,
        project_id=project_id,
        field_id=field["id"],
        single_select_option_id=options[option_name],
    )


def issue_create(args: argparse.Namespace) -> None:
    parsed_labels = parse_labels(args.labels)
    cmd = [
        "issue",
        "create",
        "--repo",
        args.repo,
        "--title",
        args.title,
        "--body",
        args.body,
        "--project",
        PROJECT_TITLE,
    ]
    if args.assignee:
        cmd += ["--assignee", args.assignee]
    for label in parsed_labels or []:
        cmd += ["--label", label]
    url = run_gh(cmd).strip()
    issue_number = int(url.rstrip("/").split("/")[-1])
    hierarchy = args.hierarchy or hierarchy_for_assignee(args.assignee)
    update_task(
        repo=args.repo,
        issue_number=issue_number,
        status=args.status or DEFAULT_STATUS,
        start_date=args.start_date or (today_iso() if PROJECT_NUMBER == 73 else None),
        target_date=args.target_date or (next_day_iso() if PROJECT_NUMBER == 73 else None),
        labels=parsed_labels,
        sync_current_sprint=True,
        hierarchy=hierarchy,
        extra_fields=args.fields,
    )
    print(json.dumps(get_issue_json(args.repo, issue_number), indent=2))


def resolve_date_field(fields: dict[str, Any], candidates: tuple[str, ...]) -> str | None:
    for name in candidates:
        if name in fields:
            return name
    return None


def update_task(
    *,
    repo: str,
    issue_number: int,
    status: str | None,
    start_date: str | None,
    target_date: str | None,
    labels: list[str] | None,
    sync_current_sprint: bool,
    hierarchy: str | None = None,
    extra_fields: list[str] | None = None,
) -> None:
    project_id = get_project_id()
    fields = get_field_catalog()
    item_id = ensure_issue_on_project(repo, issue_number)

    if status:
        set_single_select_by_name(
            fields=fields,
            item_id=item_id,
            project_id=project_id,
            field_name="Status",
            option_name=status,
        )

    if start_date is not None:
        start_field = resolve_date_field(fields, ("Start date",))
        if start_field:
            set_project_field(
                item_id=item_id,
                project_id=project_id,
                field_id=fields[start_field]["id"],
                date=start_date,
            )
        else:
            print(
                f"Warning: {PROJECT_TITLE} has no Start date field; skipped for issue #{issue_number}",
                file=sys.stderr,
            )
    if target_date is not None:
        target_field = resolve_date_field(fields, ("Target date", "Target Fix Date"))
        if target_field:
            set_project_field(
                item_id=item_id,
                project_id=project_id,
                field_id=fields[target_field]["id"],
                date=target_date,
            )
        else:
            print(
                f"Warning: {PROJECT_TITLE} has no target-date field; skipped for issue #{issue_number}",
                file=sys.stderr,
            )
    if sync_current_sprint and "Sprint" not in fields:
        sync_current_sprint = False
        print(
            f"Warning: {PROJECT_TITLE} has no Sprint field; skipped for issue #{issue_number}",
            file=sys.stderr,
        )
    if sync_current_sprint:
        try:
            sprint_id, _sprint_title = get_current_sprint_iteration_id()
            set_project_field(
                item_id=item_id,
                project_id=project_id,
                field_id=fields["Sprint"]["id"],
                iteration_id=sprint_id,
            )
        except BoardOpsError as exc:
            if "no open sprint iteration found" in str(exc) or "Sprint field not found" in str(exc):
                print(f"Warning: could not sync Sprint for issue #{issue_number}: {exc}", file=sys.stderr)
            else:
                raise
    if hierarchy is not None:
        if "Hierarchy" in fields:
            set_single_select_by_name(
                fields=fields,
                item_id=item_id,
                project_id=project_id,
                field_name="Hierarchy",
                option_name=hierarchy,
            )
        else:
            print(
                f"Warning: {PROJECT_TITLE} has no Hierarchy field; skipped for issue #{issue_number}",
                file=sys.stderr,
            )

    for spec in extra_fields or []:
        if "=" not in spec:
            raise BoardOpsError(f"--field expects Name=Option, got: {spec}")
        field_name, option_name = (part.strip() for part in spec.split("=", 1))
        if field_name not in fields:
            raise BoardOpsError(f"unknown {PROJECT_TITLE} field: {field_name}")
        if not fields[field_name].get("options"):
            raise BoardOpsError(f"field is not single-select: {field_name}")
        set_single_select_by_name(
            fields=fields,
            item_id=item_id,
            project_id=project_id,
            field_name=field_name,
            option_name=option_name,
        )

    if labels is not None:
        sync_issue_labels(repo=repo, issue_number=issue_number, labels=labels)


def cmd_update_task(args: argparse.Namespace) -> None:
    update_task(
        repo=args.repo,
        issue_number=args.issue,
        status=args.status,
        start_date=args.start_date,
        target_date=args.target_date,
        labels=parse_labels(args.labels),
        sync_current_sprint=args.sync_current_sprint,
        hierarchy=args.hierarchy,
        extra_fields=args.fields,
    )
    print(json.dumps(get_issue_json(args.repo, args.issue), indent=2))


def cmd_remove_task(args: argparse.Namespace) -> None:
    item_id = get_project_item_id_for_issue(args.repo, args.issue)
    if item_id:
        delete_project_item(item_id)
    issue = get_issue_json(args.repo, args.issue)
    print(
        json.dumps(
            {
                "removed": bool(item_id),
                "project": PROJECT_TITLE,
                "issue": issue["displayTitle"],
                "state": issue["state"],
                "url": issue["url"],
            },
            indent=2,
        )
    )


def fetch_items_graphql() -> list[dict[str, Any]]:
    page_size = 100
    cursor = None
    all_items = []
    
    while True:
        after = f', after:"{cursor}"' if cursor else ""
        query = f'''
        query {{
          organization(login:"{OWNER}") {{
            projectV2(number:{PROJECT_NUMBER}) {{
              items(first:{page_size}{after}) {{
                pageInfo {{ hasNextPage endCursor }}
                nodes {{
                  id
                  content {{
                    __typename
                    ... on Issue {{
                      number
                      title
                      url
                      repository {{ nameWithOwner }}
                      assignees(first: 10) {{ nodes {{ login }} }}
                    }}
                    ... on PullRequest {{
                      number
                      title
                      url
                      repository {{ nameWithOwner }}
                      assignees(first: 10) {{ nodes {{ login }} }}
                    }}
                  }}
                  fieldValues(first:20) {{
                    nodes {{
                      ... on ProjectV2ItemFieldSingleSelectValue {{
                        name
                        field {{ ... on ProjectV2FieldCommon {{ name }} }}
                      }}
                      ... on ProjectV2ItemFieldIterationValue {{
                        title
                        field {{ ... on ProjectV2FieldCommon {{ name }} }}
                      }}
                      ... on ProjectV2ItemFieldDateValue {{
                        date
                        field {{ ... on ProjectV2FieldCommon {{ name }} }}
                      }}
                    }}
                  }}
                }}
              }}
            }}
          }}
        }}
        '''
        data = graphql(query)
        project_v2 = data.get("data", {}).get("organization", {}).get("projectV2") or {}
        items_data = project_v2.get("items") or {}
        nodes = items_data.get("nodes") or []
        
        for node in nodes:
            item_id = node.get("id")
            content = node.get("content") or {}
            typename = content.get("__typename")
            
            # Map assignees
            assignee_nodes = content.get("assignees", {}).get("nodes") or []
            assignees = [a.get("login") for a in assignee_nodes if a.get("login")]
            
            # Repository
            repo_name = content.get("repository", {}).get("nameWithOwner")
            
            # Normalize content
            normalized_content = {
                "number": content.get("number"),
                "title": content.get("title"),
                "url": content.get("url"),
                "type": typename,
                "repository": repo_name,
            }
            
            item = {
                "id": item_id,
                "assignees": assignees,
                "content": normalized_content,
                "repository": repo_name,
            }
            
            # Process fieldValues
            for val in node.get("fieldValues", {}).get("nodes", []) or []:
                field = val.get("field") or {}
                field_name = field.get("name")
                if not field_name:
                    continue
                
                if field_name == "Hierarchy":
                    item["hierarchy"] = val.get("name")
                elif field_name == "Sector":
                    item["sector"] = val.get("name")
                elif field_name == "Workstream":
                    item["workstream"] = val.get("name")
                elif field_name == "Status":
                    item["status"] = val.get("name")
                elif field_name == "Start date":
                    item["start date"] = val.get("date")
                elif field_name == "Target date":
                    item["target date"] = val.get("date")
                elif field_name == "Sprint":
                    item["sprint"] = {
                        "title": val.get("title")
                    }
            
            all_items.append(item)
            
        if not items_data.get("pageInfo", {}).get("hasNextPage"):
            break
        cursor = items_data.get("pageInfo", {}).get("endCursor")
        
    return all_items


def fetch_project_items() -> list[dict[str, Any]]:
    page_size = 100
    cursor = None
    all_nodes: list[dict[str, Any]] = []
    while True:
        after = f', after:"{cursor}"' if cursor else ""
        query = f'''
        query {{
          organization(login:"{OWNER}") {{
            projectV2(number:{PROJECT_NUMBER}) {{
              items(first:{page_size}{after}) {{
                pageInfo {{ hasNextPage endCursor }}
                nodes {{
                  id
                  createdAt
                  content {{
                    __typename
                    ... on Issue {{
                      number
                      title
                      url
                      createdAt
                      updatedAt
                      repository {{ nameWithOwner }}
                      state
                    }}
                    ... on PullRequest {{
                      number
                      title
                      url
                      createdAt
                      updatedAt
                      repository {{ nameWithOwner }}
                      state
                    }}
                  }}
                  fieldValues(first:20) {{
                    nodes {{
                      ... on ProjectV2ItemFieldSingleSelectValue {{
                        name
                        field {{ ... on ProjectV2FieldCommon {{ name }} }}
                      }}
                      ... on ProjectV2ItemFieldDateValue {{
                        date
                        field {{ ... on ProjectV2FieldCommon {{ name }} }}
                      }}
                      ... on ProjectV2ItemFieldIterationValue {{
                        title
                        startDate
                        field {{ ... on ProjectV2FieldCommon {{ name }} }}
                      }}
                    }}
                  }}
                }}
              }}
            }}
          }}
        }}
        '''
        data = graphql(query)
        items = data["data"]["organization"]["projectV2"]["items"]
        all_nodes.extend(items["nodes"])
        if not items["pageInfo"]["hasNextPage"]:
            break
        cursor = items["pageInfo"]["endCursor"]
    return all_nodes


def normalize_items(nodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for node in nodes:
        content = node.get("content") or {}
        if not content:
            continue
        entry: dict[str, Any] = {
            "itemId": node.get("id"),
            "number": content.get("number"),
            "title": content.get("title"),
            "displayTitle": (
                f'#{content.get("number")} {content.get("title")}'
                if content.get("number") and content.get("title")
                else content.get("title")
            ),
            "url": content.get("url"),
            "repo": content.get("repository", {}).get("nameWithOwner"),
            "contentCreatedAt": content.get("createdAt"),
            "contentUpdatedAt": content.get("updatedAt"),
            "itemCreatedAt": node.get("createdAt"),
            "state": content.get("state"),
            "type": content.get("__typename"),
        }
        for value in node.get("fieldValues", {}).get("nodes", []):
            field_name = value.get("field", {}).get("name")
            if field_name == "Status":
                entry["status"] = value.get("name")
            elif field_name == "Sprint":
                entry["sprint"] = {"title": value.get("title"), "startDate": value.get("startDate")}
            elif field_name == "Start date":
                entry["startDate"] = value.get("date")
            elif field_name == "Target date":
                entry["targetDate"] = value.get("date")
        normalized.append(entry)
    return normalized


def date_in_range(value: str | None, start: str, end: str) -> bool:
    if not value:
        return False
    iso = value[:10]
    return start <= iso <= end


def cmd_summary(args: argparse.Namespace) -> None:
    items = normalize_items(fetch_project_items())
    filtered = [
        item
        for item in items
        if date_in_range(item.get("contentCreatedAt") or item.get("itemCreatedAt"), args.date_from, args.date_to)
    ]
    status_counts = Counter(item.get("status", "No status") for item in filtered)
    repo_counts = Counter(item.get("repo", "unknown") for item in filtered)
    research = [item for item in filtered if item.get("repo") == args.repo]
    research_status = Counter(item.get("status", "No status") for item in research)
    payload = {
        "total": len(filtered),
        "status_counts": dict(sorted(status_counts.items(), key=lambda kv: (-kv[1], kv[0]))),
        "repo_counts": dict(sorted(repo_counts.items(), key=lambda kv: (-kv[1], kv[0]))),
        "repo_focus": args.repo,
        "repo_focus_status_counts": dict(sorted(research_status.items(), key=lambda kv: (-kv[1], kv[0]))),
        "repo_focus_items": sorted(
            research,
            key=lambda item: item.get("contentCreatedAt") or item.get("itemCreatedAt") or "",
        ),
    }
    print(json.dumps(payload, indent=2))


def cmd_audit_state(args: argparse.Namespace) -> None:
    items = normalize_items(fetch_project_items())
    if args.repo:
        items = [item for item in items if item.get("repo") == args.repo]
    issue_items = [item for item in items if item.get("type") == "Issue"]
    closed_not_done = [
        item
        for item in issue_items
        if item.get("state") == "CLOSED" and item.get("status") != "Done"
    ]
    open_done = [
        item
        for item in issue_items
        if item.get("state") == "OPEN" and item.get("status") == "Done"
    ]
    payload = {
        "project": PROJECT_TITLE,
        "repo": args.repo or "all",
        "closed_not_done": sorted(closed_not_done, key=lambda item: item.get("displayTitle") or ""),
        "open_done": sorted(open_done, key=lambda item: item.get("displayTitle") or ""),
    }
    print(json.dumps(payload, indent=2))


def cmd_show_open_work(args: argparse.Namespace) -> None:
    issue_args = [
        "issue",
        "list",
        "--repo",
        args.repo,
        "--state",
        "open",
        "--limit",
        str(args.limit),
        "--json",
        "number,title,createdAt,assignees,projectItems,url,labels,state",
    ]
    if args.assignee:
        query = f"assignee:{args.assignee}"
        issue_args = [
            "issue",
            "list",
            "--repo",
            args.repo,
            "--search",
            query,
            "--state",
            "open",
            "--limit",
            str(args.limit),
            "--json",
            "number,title,createdAt,assignees,projectItems,url,labels,state",
        ]
    issues = run_gh_json(issue_args)
    filtered = []
    for issue in issues:
        if any(item.get("title") == PROJECT_TITLE for item in issue.get("projectItems", [])):
            issue["displayTitle"] = f'#{issue["number"]} {issue["title"]}'
            issue["labelNames"] = [label["name"] for label in issue.get("labels", [])]
            filtered.append(issue)
    print(json.dumps(filtered, indent=2))


# Activation requires review of the calibration results.
ESTIMATE_GATE = {"enabled": False, "from": dt.date(2027, 1, 12), "kinds": {"epic", "release"}}


def estimate_fields(body: str) -> dict[str, str]:
    fields = {}
    pending = None
    aliases = {
        "most likely to break it": "breaker",
        "most likely breaker": "breaker",
        "likely breaker": "breaker",
        "most likely cause of delay": "breaker",
        "based on": "history",
        "history used": "history",
    }
    for raw in body.splitlines():
        line = raw.strip().lstrip("#- ").replace("*", "").strip()
        if not line:
            continue
        if re.match(r"^(?:status: *)?scope changed\b", line, re.I):
            fields["changed"] = "yes"
            pending = None
            continue
        name, sep, value = line.partition(":")
        key = name.partition("(")[0].strip().lower()
        key = aliases.get(key, key)
        if key in {"best case", "worst case", "breaker", "history", "actual finish"}:
            if "changed" in fields and key == "best case":
                fields.clear()
            pending = key
            fields[key] = ""
            line = value.strip()
        elif raw.lstrip().startswith("#") or (sep and not line[0].isdigit()):
            pending = None
        if pending and line:
            if line.lower().strip("_") not in {"no response", "tbd", "n/a", "unknown"}:
                fields[pending] = line
            pending = None
    return fields


def estimate_date(value: str) -> dt.date | dt.datetime | None:
    try:
        if len(value) == 10:
            return dt.date.fromisoformat(value)
        stamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if stamp.tzinfo:
            return stamp.astimezone(dt.timezone.utc)
    except ValueError:
        pass
    return None


def cmd_estimate_reminders(args: argparse.Namespace) -> None:
    """Read an offline issue export. Append only normalized, closed outcomes."""
    try:
        with open(args.issues, encoding="utf-8") as stream:
            issues = json.load(stream)
        if not isinstance(issues, list):
            raise ValueError
        seen = set()
        if args.log and os.path.exists(args.log):
            with open(args.log, encoding="utf-8") as stream:
                seen.update(line.strip() for line in stream)
        for issue in issues:
            if not isinstance(issue, dict) or type(issue.get("number")) is not int or "pull_request" in issue:
                continue
            labels = issue.get("labels")
            kinds = {
                str(item.get("name") if isinstance(item, dict) else item).lower()
                for item in (labels if isinstance(labels, list) else [])
            }
            title = str(issue.get("title", ""))
            match = re.match(r"^\s*\[?(epic|plan|task|release|hotfix)\b", title, re.I)
            if match:
                kinds.add(match[1].lower())
            if "hotfix" in kinds or re.search(r"\[hotfix\]", title, re.I):
                continue
            if not kinds & {"epic", "plan", "task", "release", "enhancement"}:
                continue
            number = issue["number"]
            fields = estimate_fields(str(issue.get("body") or ""))
            missing = [key for key in ("best case", "worst case", "breaker") if not fields.get(key)]
            if "changed" in fields:
                missing = ["new estimate after scope change"]
            if missing:
                print(f"#{number} estimate reminder: {', '.join(missing)}")
            if str(issue.get("state")).lower() != "closed":
                continue
            history = fields.get("history", "")
            count = re.search(
                r"(?:\b\d+ of |\bn\s*=\s*|(?<![\d/])\d+/)(\d+)\b(?!/)|\b(\d+)\s+runs?\b",
                history, re.I,
            )
            runs = 0 if history.lower().startswith("no history") else None
            if count:
                runs = int(count[1] or count[2])
            promise = estimate_date(fields.get("worst case", ""))
            closed = issue.get("closedAt") or issue.get("closed_at")
            actual = estimate_date(fields.get("actual finish") or str(closed))
            held = None
            if promise and actual and "changed" not in fields:
                if not isinstance(promise, dt.datetime):
                    held = (actual.date() if isinstance(actual, dt.datetime) else actual) <= promise
                elif isinstance(actual, dt.datetime):
                    held = actual <= promise
            record = json.dumps({
                "issue": number,
                "promise": promise.isoformat() if promise else None,
                "actual_finish": actual.isoformat() if actual else None,
                "worst_held": held,
                "runs": runs,
                "scope_changed": "changed" in fields,
            })
            if args.log:
                if record not in seen:
                    with open(args.log, "a", encoding="utf-8") as stream:
                        print(record, file=stream)
                    seen.add(record)
            else:
                print(record)
    except (OSError, ValueError, TypeError, RecursionError):
        print("Estimate reminder could not read the export or record results.", file=sys.stderr)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Hussh GitHub board helper (profile-aware)")
    parser.add_argument(
        "--board",
        choices=sorted(BOARD_PROFILES),
        default=DEFAULT_BOARD,
        help="Board profile to operate on (default: action-items / project 79; historical read-only: engineering-core / project 73)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    reminders = sub.add_parser("estimate-reminders", help="Check estimates offline without blocking")
    reminders.add_argument("issues", help="Issue JSON array with number, title, labels, body, state and closedAt. Use ISO dates or timestamps with offsets in estimates.")
    reminders.add_argument("--log", help="Append closed outcomes as JSON lines instead of printing them")
    reminders.set_defaults(func=cmd_estimate_reminders)

    summary = sub.add_parser("summary")
    summary.add_argument("--from", dest="date_from", required=True)
    summary.add_argument("--to", dest="date_to", required=True)
    summary.add_argument("--repo", default=DEFAULT_REPO)
    summary.set_defaults(func=cmd_summary)

    create = sub.add_parser("create-task")
    create.add_argument("--repo", default=DEFAULT_REPO)
    create.add_argument("--title", required=True)
    create.add_argument("--body", required=True)
    create.add_argument("--assignee")
    create.add_argument("--status", default=None)
    create.add_argument("--start-date", help="Defaults to today for Engineering Core; unset for Action Items")
    create.add_argument("--target-date", help="Defaults to tomorrow for Engineering Core; unset for Action Items")
    create.add_argument("--labels")
    create.add_argument("--hierarchy")
    create.add_argument(
        "--field",
        dest="fields",
        action="append",
        help="Extra single-select assignment as 'Name=Option' (repeatable), e.g. --field 'Severity=P0 Critical'",
    )
    create.set_defaults(func=issue_create)

    update = sub.add_parser("update-task")
    update.add_argument("--repo", default=DEFAULT_REPO)
    update.add_argument("--issue", type=int, required=True)
    update.add_argument("--status")
    update.add_argument("--start-date")
    update.add_argument("--target-date")
    update.add_argument("--labels")
    update.add_argument("--hierarchy")
    update.add_argument(
        "--field",
        dest="fields",
        action="append",
        help="Extra single-select assignment as 'Name=Option' (repeatable)",
    )
    update.add_argument("--sync-current-sprint", action="store_true")
    update.set_defaults(func=cmd_update_task)

    remove = sub.add_parser("remove-task")
    remove.add_argument("--repo", default=DEFAULT_REPO)
    remove.add_argument("--issue", type=int, required=True)
    remove.set_defaults(func=cmd_remove_task)

    audit = sub.add_parser("audit-state")
    audit.add_argument("--repo")
    audit.set_defaults(func=cmd_audit_state)

    open_work = sub.add_parser("show-open-work")
    open_work.add_argument("--repo", default=DEFAULT_REPO)
    open_work.add_argument("--assignee")
    open_work.add_argument("--limit", type=int, default=100)
    open_work.set_defaults(func=cmd_show_open_work)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        apply_board_profile(args.board)
        args.func(args)
    except BoardOpsError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
