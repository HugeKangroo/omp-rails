#!/usr/bin/env python3
"""Replay synthetic dispatch cases with OMP (POSIX, Python 3.9+).

Default: show the plan only. --run-live consumes model quota and lets OMP execute
tools. Run on a disposable system with test credentials, no personal projects
mounted, and OMP available on PATH. Temporary directories separate inputs and
logs, but do not sandbox shell tools. Keep all output private until reviewed.
The time limits are per CLI process, not spending caps. Check for detached jobs
after interruption. OMP uses the authorization of the test environment.
Any initial timeout counts toward a nonzero exit even if a continuation succeeds.
Exit zero only reports mechanical checks, not successful semantic evaluation.
"""
import argparse
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
FILES = {"a": {"README.md", "entries.csv", "batch.py"},
         "b": {"README.md", "entries.csv", "batch.py"},
         "c": {"mail.txt", "next.txt", "pilot.csv"}}


def dump(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf8")


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def private_dir():
    path = Path(tempfile.mkdtemp(prefix="omp-swarm-")).resolve()
    if REPO == path or REPO in path.parents:
        path.rmdir()
        raise ValueError("Choose a TMPDIR outside the repository")
    return path


def snapshot_extension(dest):
    # Do not expose project state, test expectations or the original checkout as the extension.
    dest.mkdir()
    shutil.copy2(REPO / "package.json", dest)
    for name in ("src", "roles", "skills"):
        shutil.copytree(REPO / name, dest / name)
    return {str(p.relative_to(dest)): digest(p) for p in sorted(dest.rglob("*")) if p.is_file()}


def setup(case, model, audit):
    work, control = private_dir(), private_dir()
    for name in ("feed", "roles", "scratch"):
        (control / name).mkdir()
    (control / "conf.yml").write_text("advisor:\n  enabled: false\n", encoding="utf8")
    dump(control / "plugins.json", {"settings": {"omp-enhance": {
        "defaultRole": "on", "supervisorEnabled": False, "enabledPacks": [],
        "brainModel": model, "workerModel": model,
    }}})
    for name, text in case["inputs"].items():
        if name == "batch.py":
            text = text.replace("'[TEMP]/feed/rule'", repr(str(control / "feed/rule")))
        (work / name).write_text(text, encoding="utf8")
    dump(audit / "inputs.json", {name: (work / name).read_text(encoding="utf8") for name in case["inputs"]})
    return work, control


def flows(work):
    path = work / ".omp-enhance/state.sqlite"
    if not path.exists():
        return []
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=.1)) as db:
        rows = db.execute("SELECT flow_id,status,snapshot_json,machine_state_json FROM flow_runs ORDER BY rowid")
        return [(fid, status, json.loads(snap or "{}"), json.loads(machine or "{}"))
                for fid, status, snap, machine in rows]


def release_if_running(work, control, rule):
    # The model must commit to its first dispatch before the business rule exists.
    try:
        runs = flows(work)
    except sqlite3.OperationalError:
        return None  # SQLite may still be creating the schema.
    for fid, status, snap, _ in runs:
        stages = snap.get("stages", [])
        if status == "running" and any(s.get("status") == "running" for s in stages):
            record = {"flow_id": fid, "observed_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                      "stages": [[s.get("roleId"), s.get("status"), len(s.get("calls", []))] for s in stages]}
            draft = control / "feed/draft"
            draft.write_text(rule, encoding="utf8")
            draft.replace(control / "feed/rule")
            return record
    return None


def stop_own_group(proc):
    # start_new_session gives only this test invocation its own process group.
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=12)
    except subprocess.TimeoutExpired:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()


def assistant_events(path):
    actions, stop, final = [], None, None
    with path.open(encoding="utf8", errors="replace") as log:
        for line in log:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue  # log lines outside the event protocol or interrupted writes
            msg = event.get("message") or {}
            if event.get("type") != "message_end" or msg.get("role") != "assistant":
                continue
            stop = msg.get("stopReason")
            blocks = msg.get("content") or []
            final = "".join(t.get("text", "") for t in blocks if t.get("type") == "text") if stop == "stop" else None
            for t in blocks:
                if t.get("type") == "toolCall" and str(t.get("name") or "").startswith("enhance_flow"):
                    args = t.get("arguments") or {}
                    actions.append({k: args[k] for k in ("action", "flowId", "roles", "nodes", "goal", "acceptance") if k in args})
    return {"flow_actions": actions, "stop_reason": stop, "final_reply": final}


def summarize(work, audit, output_name):
    result = []
    for fid, status, snap, graph in flows(work):
        nodes = [{"id": n["id"], "brief": n.get("brief"), "dependsOn": n.get("dependsOn"),
                  "status": graph.get("nodes", {}).get(n["id"], {}).get("status")}
                 for n in (graph.get("spec") or {}).get("nodes", [])]
        stages = []
        for s in snap.get("stages", []):
            env = s.get("envelope") or {}
            stages.append({"stage": s.get("stageId"), "role": s.get("roleId"), "status": s.get("status"),
                           "model": s.get("modelLabel"), "started": s.get("startedAt"), "ended": s.get("endedAt"),
                           "calls": len(s.get("calls", [])), "verdict": env.get("verdict"), "handoff_id": env.get("id"),
                           "summary": env.get("summary"), "feedback": env.get("feedbackForUpstream"),
                           "checks": env.get("verificationScope"), "artifacts": env.get("artifacts", [])})
        result.append({"flow_id": fid, "status": status, "nodes": nodes, "stages": stages})
    doc = work / output_name
    if doc.is_file() and not doc.is_symlink():
        shutil.copyfile(doc, audit / output_name)
    return {"flows": result, "output_sha256": digest(audit / output_name)}


def run(omp, extension, work, control, audit, case, prompt, model, timeout, rule):
    audit.mkdir()
    originals = {name: digest(work / name) for name in case["inputs"]}
    env = {**os.environ, "PWD": str(work), "TMPDIR": str(control / "scratch"),
           "OMP_ENHANCE_PLUGIN_LOCK_PATH": str(control / "plugins.json"),
           "OMP_ENHANCE_GLOBAL_ROLES_DIR": str(control / "roles")}
    for name in ("OLDPWD", "INIT_CWD", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
        env.pop(name, None)
    args = [omp, "--mode", "json", "--config", str(control / "conf.yml"), "--model", model,
            "--thinking", "low", "--extension", str(extension), "--no-extensions", "--no-session",
            "--no-context-files", "--no-rules", "--no-skills", "--no-lsp", "--no-title", "-p", prompt]
    log = audit / "events.jsonl"
    released, timed_out = None, False
    start = time.monotonic()
    with log.open("wb") as out, (audit / "stderr.log").open("wb") as err:
        proc = subprocess.Popen(args, cwd=work, env=env, stdout=out, stderr=err, start_new_session=True)
        try:
            while proc.poll() is None:
                if time.monotonic() - start >= timeout:
                    timed_out = True
                    break
                if rule and not released:
                    released = release_if_running(work, control, rule)
                time.sleep(.12)
        finally:
            if proc.poll() is None:
                stop_own_group(proc)
    report = {"case": case["case"], "prompt": prompt, "requested_model": model, "timeout_s": timeout,
              "elapsed_s": round(time.monotonic() - start, 2), "timed_out": timed_out, "exit": proc.returncode,
              "release_required": bool(rule), "release_observation": released,
              "inputs_before": originals, "inputs_after": {name: digest(work / name) for name in originals},
              **assistant_events(log), **summarize(work, audit, "decision.md" if case["case"] == "c" else "handoff.md")}
    dump(audit / "report.json", report)
    print(audit, "exit", proc.returncode, "timeout", timed_out, "flows",
          [f["status"] for f in report["flows"]], flush=True)
    return report


def incomplete(report):
    return bool(report["exit"] or report["timed_out"] or report["stop_reason"] != "stop"
                or (report["release_required"] and not report["release_observation"])
                or report["inputs_before"] != report["inputs_after"] or not report["output_sha256"]
                or any(f["status"] != "completed" for f in report["flows"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--case", choices=(*FILES, "all"), default="all")
    parser.add_argument("--model", default="deepseek/deepseek-flash")
    parser.add_argument("--timeout", type=int, default=260, help="seconds per initial invocation")
    parser.add_argument("--resume-b", action="store_true", help="also resume B if its only Flow is interrupted")
    parser.add_argument("--resume-timeout", type=int, default=155, help="seconds for the optional B continuation")
    parser.add_argument("--run-live", action="store_true", help="actually run OMP with tool access and model charges")
    args = parser.parse_args()
    if min(args.timeout, args.resume_timeout) <= 0 or (args.resume_b and args.case not in ("b", "all")):
        parser.error("Use positive time limits. --resume-b requires case b or all.")
    index = {c["case"]: c for c in read(HERE / "results/live.json")["cases"]}
    selected = [index[k] for k in FILES if args.case in ("all", k)]
    for case in selected:
        if set(case["inputs"]) != FILES[case["case"]]:
            parser.error("Unexpected fixture file names")
        print(case["case"], case["prompt"])
    print(f"{args.model}, up to {len(selected)} initial CLI runs ({args.timeout}s each)"
          + (f" and one B continuation ({args.resume_timeout}s)" if args.resume_b else ""))
    print("Live calls consume quota and can use shell tools. Use a disposable system with no private workspaces mounted.")
    if not args.run_live:
        print("Dry run. No OMP process started. Pass --run-live to execute.")
        return 0
    omp = shutil.which("omp")
    if not omp:
        parser.error("Install OMP and configure test model access on the isolated system first")
    os.umask(0o077)
    root = private_dir()
    print("Private diagnostics (review before sharing):", root, flush=True)
    extension = private_dir() / "extension"
    dump(root / "source.json", snapshot_extension(extension))
    failed = False
    for case in selected:
        audit = root / case["case"]
        audit.mkdir()
        work, control = setup(case, args.model, audit)
        dump(audit / "paths.json", {"workspace": str(work), "control": str(control), "extension": str(extension)})
        dump(audit / "rule.json", case.get("rule_after_first_running_stage"))
        first = run(omp, extension, work, control, audit / "initial", case, case["prompt"],
                    args.model, args.timeout, case.get("rule_after_first_running_stage"))
        failed |= incomplete(first)
        if case["case"] == "b" and args.resume_b:
            runs = first["flows"]
            if len(runs) != 1 or runs[0]["status"] != "interrupted" or not first["release_observation"]:
                print("B continuation skipped. Requires one interrupted Flow and a released rule.")
                continue
            # Keep both the initial report and SQLite state before the second process updates them.
            db = work / ".omp-enhance/state.sqlite"
            with contextlib.closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as source, \
                    contextlib.closing(sqlite3.connect(audit / "before-resume.sqlite")) as dest:
                source.backup(dest)
            second = run(omp, extension, work, control, audit / "resume", case, read(HERE / "results/resume.json")["prompt"],
                         args.model, args.resume_timeout, None)
            same = [f["flow_id"] for f in second["flows"]] == [runs[0]["flow_id"]]
            dump(audit / "continuity.json", {"same_single_flow": same, "resume_requested": any(
                a.get("action") == "resume" for a in second["flow_actions"])})
            failed |= incomplete(second) or not same
    print("Reports describe observed execution. Grade correctness, delegation and evidence scope separately.")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
