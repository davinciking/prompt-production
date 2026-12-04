#!/usr/bin/env python3
"""
Run the dashboard with editing turned on.

    python3 serve.py           # your real data, opens http://localhost:8765
    python3 serve.py --demo    # the demo data in data_demo/
    python3 serve.py --port 9000

It only listens on this Mac (127.0.0.1), uses only built-in Python, and saves what you
enter in the dashboard (Reel length, hooks, experiments, settings) to files in data/.
Press Ctrl+C to stop it.
"""

import argparse
import json
import os
import subprocess
import sys
import threading
import time
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import fetch_insights as fi

HERE = os.path.dirname(os.path.abspath(__file__))
MAX_BODY = 1_000_000
MAX_TEXT = 4000
LOCK = threading.Lock()
PORT = 8765


# ---------------------------------------------------------------- storage helpers

def data_path(name):
    return os.path.join(fi.DATA, name)


def read(name, default):
    return fi.read_json(name, default)


def write(name, obj):
    fi.write_json(name, obj)   # atomic (write temp file, then rename)


def clean_value(v):
    """Only simple values are stored: text, numbers, true/false, or lists of short text."""
    if v is None or isinstance(v, bool) or isinstance(v, (int, float)):
        return v
    if isinstance(v, str):
        return v[:MAX_TEXT]
    if isinstance(v, list):
        return [str(x)[:200] for x in v[:50]]
    raise ValueError("unsupported value type")


def clean_fields(fields):
    if not isinstance(fields, dict):
        raise ValueError("fields must be an object")
    out = {}
    for k, v in fields.items():
        k = str(k)[:64]
        if not k.replace("_", "").replace("-", "").isalnum():
            raise ValueError(f"bad field name: {k}")
        out[k] = clean_value(v)
    return out


def current_data():
    """Assemble dashboard data fresh from the saved files."""
    fi.warnings.clear()
    profile = fi.load_profile_cache()
    if not profile:
        # Older installs: fall back to what's in dashboard_data.js
        js = data_path("dashboard_data.js")
        if os.path.exists(js):
            with open(js) as f:
                txt = f.read()
            try:
                old = json.loads(txt[txt.index("=") + 1:].rstrip().rstrip(";"))
                profile = old.get("profile", {})
                fi.warnings.extend(old.get("warnings", []))
            except (ValueError, json.JSONDecodeError):
                profile = {}
    demo = os.path.abspath(fi.DATA) == os.path.abspath(fi.DEMO_DATA)
    data = fi.assemble_data(profile, read("account_daily.json", []), fi.read_history(),
                            read("media.json", []), read("demographics.json", {}), demo=demo)
    status_js = data_path("fetch_status.js")
    if os.path.exists(status_js):
        with open(status_js) as f:
            txt = f.read()
        try:
            data["status"] = json.loads(txt[txt.index("=") + 1:].rstrip().rstrip(";"))
        except (ValueError, json.JSONDecodeError):
            pass
    data["snapshot_status"] = read("snapshot_status.json", None)
    data["editable"] = True
    return data


# ---------------------------------------------------------------- request handler

class Handler(BaseHTTPRequestHandler):
    server_version = "IGDashboard/2"

    def log_message(self, fmt, *args):
        if "--quiet" not in sys.argv:
            sys.stderr.write("  " + (fmt % args) + "\n")

    # --- safety: only answer requests addressed to this Mac
    def _host_ok(self):
        host = (self.headers.get("Host") or "").lower()
        return host in (f"127.0.0.1:{PORT}", f"localhost:{PORT}")

    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _err(self, code, msg):
        self._send(code, {"ok": False, "error": msg})

    def do_GET(self):
        if not self._host_ok():
            return self._err(403, "bad host")
        path = self.path.split("?", 1)[0]
        if path in ("/", "/dashboard.html"):
            with open(os.path.join(HERE, "dashboard.html"), "rb") as f:
                return self._send(200, f.read(), "text/html; charset=utf-8")
        if path == "/api/data":
            with LOCK:
                return self._send(200, current_data())
        if path.startswith("/data/") and path.endswith(".js"):
            name = os.path.basename(path)
            if name in ("dashboard_data.js", "fetch_status.js") and os.path.exists(data_path(name)):
                with open(data_path(name), "rb") as f:
                    return self._send(200, f.read(), "application/javascript")
            return self._send(200, b"", "application/javascript")
        return self._err(404, "not found")

    def do_POST(self):
        if not self._host_ok():
            return self._err(403, "bad host")
        # A custom header + JSON body means other websites can't post here from your browser.
        if self.headers.get("X-IG-Dashboard") != "1" or \
                not (self.headers.get("Content-Type") or "").startswith("application/json"):
            return self._err(403, "missing dashboard header")
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            return self._err(413, "too large")
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return self._err(400, "bad JSON")
        path = self.path.split("?", 1)[0]
        try:
            with LOCK:
                if path == "/api/metadata":
                    return self._send(200, self.save_metadata(body))
                if path == "/api/experiments":
                    return self._send(200, self.save_experiment(body))
                if path == "/api/experiments/delete":
                    return self._send(200, self.delete_experiment(body))
                if path == "/api/settings":
                    return self._send(200, self.save_settings(body))
            if path == "/api/refresh":
                return self._send(200, self.refresh(body))
        except ValueError as e:
            return self._err(400, str(e))
        return self._err(404, "not found")

    # --- actions
    def save_metadata(self, body):
        ids = body.get("ids") or ([body["id"]] if body.get("id") else [])
        if not ids or not all(isinstance(i, str) and len(i) < 64 for i in ids):
            raise ValueError("ids required")
        fields = clean_fields(body.get("fields", {}))
        meta = read("metadata.json", {})
        for i in ids:
            row = meta.get(i, {})
            for k, v in fields.items():
                if v is None or v == "":
                    row.pop(k, None)
                else:
                    row[k] = v
            if row:
                meta[i] = row
            else:
                meta.pop(i, None)
        write("metadata.json", meta)
        return {"ok": True, "metadata": {i: meta.get(i, {}) for i in ids}}

    def save_experiment(self, body):
        exp = body.get("experiment")
        if not isinstance(exp, dict) or not str(exp.get("name", "")).strip():
            raise ValueError("experiment needs a name")
        allowed = {"id", "name", "template", "status", "variable", "hypothesis", "constant", "variants",
                   "variant_labels", "primary", "secondary", "min_per_variant", "custom_fields", "created", "notes"}
        exp = {k: v for k, v in exp.items() if k in allowed}
        exp["variants"] = [str(v)[:60] for v in (exp.get("variants") or []) if str(v).strip()][:8]
        if len(exp["variants"]) < 2:
            raise ValueError("an experiment needs at least 2 variants")
        exp["secondary"] = [str(v)[:64] for v in (exp.get("secondary") or [])][:12]
        exp["custom_fields"] = [
            {"key": "".join(c for c in str(f.get("key") or f.get("label", "")).lower().replace(" ", "_")
                            if c.isalnum() or c == "_")[:40] or f"field{n}",
             "label": str(f.get("label", ""))[:60], "type": f.get("type") if f.get("type") in
             ("number", "text", "choice") else "text",
             "options": [str(o)[:60] for o in (f.get("options") or [])][:20],
             "higher_is_better": bool(f.get("higher_is_better", True))}
            for n, f in enumerate(exp.get("custom_fields") or []) if isinstance(f, dict)][:12]
        for k in ("name", "hypothesis", "constant", "variable", "notes"):
            if k in exp:
                exp[k] = str(exp[k])[:MAX_TEXT]
        exp["min_per_variant"] = max(2, min(50, int(exp.get("min_per_variant") or 3)))
        exps = read("experiments.json", [])
        if not exp.get("id"):
            exp["id"] = "exp_" + uuid.uuid4().hex[:8]
            exp["created"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        exps = [e for e in exps if e.get("id") != exp["id"]] + [exp]
        write("experiments.json", exps)
        return {"ok": True, "experiment": exp}

    def delete_experiment(self, body):
        eid = body.get("id")
        exps = [e for e in read("experiments.json", []) if e.get("id") != eid]
        write("experiments.json", exps)
        # unassign posts so nothing points at a deleted experiment
        meta = read("metadata.json", {})
        for row in meta.values():
            if row.get("experiment") == eid:
                row.pop("experiment", None)
                row.pop("variant", None)
        write("metadata.json", meta)
        return {"ok": True}

    def save_settings(self, body):
        s = body.get("settings")
        if not isinstance(s, dict):
            raise ValueError("settings required")
        out = fi.load_settings()
        if "timezone" in s:
            out["timezone"] = str(s["timezone"])[:64]
        if "completion_target" in s:
            out["completion_target"] = max(0.05, min(1.0, float(s["completion_target"])))
        if "check_hour" in s:
            out["check_hour"] = max(1, min(24, int(s["check_hour"])))
        if "windows" in s and isinstance(s["windows"], list):
            out["windows"] = [{"label": str(w.get("label", ""))[:30],
                               "days": [int(d) for d in w.get("days", []) if 0 <= int(d) <= 6],
                               "start": max(0, min(23, int(w.get("start", 0)))),
                               "end": max(1, min(24, int(w.get("end", 24))))}
                              for w in s["windows"][:6] if isinstance(w, dict)]
        for k in ("hook_categories", "pillars", "ctas"):
            if k in s and isinstance(s[k], list):
                out[k] = [str(x).strip()[:60] for x in s[k] if str(x).strip()][:40]
        write("settings.json", out)
        return {"ok": True, "settings": out}

    def refresh(self, body):
        """Run the fetch script now ('Refresh' button)."""
        if os.path.abspath(fi.DATA) == os.path.abspath(fi.DEMO_DATA):
            return {"ok": False, "output": "Demo mode: nothing to fetch. Run serve.py without --demo for real data."}
        args = [sys.executable, os.path.join(HERE, "fetch_insights.py")]
        if body.get("mode") == "snapshot":
            args.append("--snapshot")
        try:
            r = subprocess.run(args, cwd=HERE, capture_output=True, text=True, timeout=600)
        except subprocess.TimeoutExpired:
            return {"ok": False, "output": "The fetch took longer than 10 minutes and was stopped."}
        out = (r.stdout + r.stderr)[-4000:]
        return {"ok": r.returncode == 0, "output": out}


def main():
    global PORT
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--demo", action="store_true", help="show the demo data (data_demo/)")
    ap.add_argument("--port", type=int, default=PORT)
    ap.add_argument("--no-browser", action="store_true", help="don't open the browser automatically")
    ap.add_argument("--quiet", action="store_true", help="don't print each request")
    args = ap.parse_args()
    PORT = args.port
    if args.demo:
        fi.DATA = fi.DEMO_DATA
        if not os.path.exists(os.path.join(fi.DATA, "media.json")):
            print("No demo data yet. Creating it with: python3 fetch_insights.py --demo")
            subprocess.run([sys.executable, os.path.join(HERE, "fetch_insights.py"), "--demo"], cwd=HERE)
    os.makedirs(fi.DATA, exist_ok=True)
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        sys.exit(f"Port {PORT} is busy. Is the dashboard already running? Or try: python3 serve.py --port {PORT + 1}")
    url = f"http://localhost:{PORT}/"
    print(f"Dashboard running at {url}  ({'DEMO data' if args.demo else 'your data'})")
    print("Leave this window open while you use it. Press Ctrl+C to stop.")
    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
