"""Extract only navigation geometry or numeric Instruments data. Never emit raw UI/trace XML."""
import json
import re
import sys
import xml.etree.ElementTree as ET

TABLES = ("hitches-lifetime-interval", "coreanimation-lifetime-interval")


def nav(root):
    labels = {"One": "Chat", "Chat": "Chat", "Feed": "Feed", "Dashboard": "Dashboard", "Connect": "Connect"}
    points, selected, rectangles = {}, [], []
    for node in root.iter("node"):
        name = labels.get(node.get("content-desc") or node.get("text"))
        if not name or node.get("package") != "com.hussh.app" or node.get("enabled") != "true":
            continue
        if node.get("clickable") != "true" or node.get("visible-to-user") == "false":
            continue
        bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
        if not bounds or name in points:
            raise ValueError("Ambiguous navigation")
        x, y, right, bottom = map(int, bounds.groups())
        if right <= x or bottom <= y:
            raise ValueError("Empty navigation target")
        rectangles.append((x, y, right, bottom))
        points[name] = [(x + right) // 2, (y + bottom) // 2]
        if node.get("checked") == "true" or node.get("selected") == "true":
            selected.append(name)
    if len(points) != 4 or len(selected) != 1 or len({p[0] for p in points.values()}) != 4:
        raise ValueError("Four distinct tabs and a unique selection required")
    rectangles.sort()
    if (max(r[1] for r in rectangles) >= min(r[3] for r in rectangles)
            or any(a[2] > b[0] for a, b in zip(rectangles, rectangles[1:]))):
        raise ValueError("Targets must form one distinct row")
    return {"points": points, "selected": selected[0]}


def toc(root):
    run, = root.findall("./run")
    tables = {e.get("schema") for e in run.findall("./data/table")}
    table = next(t for t in TABLES if t in tables)
    seconds = float(run.findtext("./info/summary/duration"))
    if not 0 < seconds < float("inf") or run.get("number") != "1":
        raise ValueError("Invalid run")
    return {"table": table, "durationMs": seconds * 1000}


def trace(root):
    node, = root.findall("./node")
    schema, = node.findall("./schema")
    table = schema.get("name")
    if table not in TABLES:
        raise ValueError("Unsupported Instruments table")
    keys = [col.findtext("mnemonic") or col.get("mnemonic") for col in schema.findall("./col")]
    wanted = ["duration", "hitch-duration"]
    if "refresh-interval" in keys:
        wanted.append("refresh-interval")
    if any(keys.count(k) != 1 for k in wanted):
        raise ValueError("Missing or ambiguous timing column")
    ids = {}
    for elem in node.iter():
        if "id" in elem.attrib:
            key = (elem.tag, elem.get("id"))
            if key in ids:
                raise ValueError("Duplicate ID")
            ids[key] = elem

    def value(cell, key):
        if "ref" in cell.attrib:
            cell = ids[(cell.tag, cell.get("ref"))]
        raw = (cell.text or "").strip()
        if not raw and key == "hitch-duration" and table == "coreanimation-lifetime-interval":
            return None
        if not re.fullmatch(r"\d+", raw) or int(raw) >= 2**53:
            raise ValueError("Raw integer nanoseconds required")
        return int(raw)

    rows = []
    for row in node.findall("./row"):
        if len(row) != len(keys):
            raise ValueError("Unaligned trace row")
        rows.append({k: value(row[keys.index(k)], k) for k in wanted})
    return {"table": table, "rows": rows}


data = sys.stdin.buffer.read()
if b"<!DOCTYPE" in data:
    raise ValueError("Unsupported document type")
mode = sys.argv[1]
if mode == "nav":
    data = data[:data.index(b"</hierarchy>") + len(b"</hierarchy>")]
print(json.dumps({"nav": nav, "trace": trace, "toc": toc}[mode](ET.fromstring(data))))
