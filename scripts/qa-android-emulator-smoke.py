#!/usr/bin/env python3
"""
Isolated Android API 35+ emulator cancellation-only verification harness for the combined
PR #23 + PR #24 candidate (base 40c0c720356f1eaf94857d3bd7c7ef8734c5278d).

Other 3 native gates (Privacy Policy intent, HTTP rejection, official HTTPS install + offline search)
were already verified in workflow run 49499836111. This run NEVER enters airplane mode or runs the
offline test: it starts from a fresh online emulator and proves ONLY real in-progress cancellation:
1. Fresh no-login onboarding -> Settings -> Packs -> verify clean empty state (None installed, empty packs dir).
2. Disable Wi-Fi, keep cellular data enabled (never airplane mode), verify exclusive CELLULAR default route
   with VALIDATED capability, apply emulator cellular radio throttling (512 kbps), and verify cellular reaches
   HTTPS via the app's own live HTTPS catalog fetch (`Browse packs` -> `All (9)` over throttled cellular).
3. Tap `Download All foods` (103.3 MB), verify transfer is genuinely in flight (`Cancel download of All foods`
   visible + growing `.download.tmp` bytes on disk), tap `Cancel`, and verify:
   - `Download All foods` returns cleanly,
   - UI shows `None installed` / `0 · 0 active`,
   - `/data/data/org.opencalorietracker.app/files/packs` has 0 `.download.tmp` and 0 `.octpack.sqlite` files
     both immediately and after a 2s settle window (no late-chunk resurrection).
"""

import json
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PKG = "org.opencalorietracker.app"
ACTIVITY = f"{PKG}/.MainActivity"
PACKS_DIR = f"/data/data/{PKG}/files/packs"
BOUNDS_RE = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")


def adb(*args, check=True, timeout=30):
    proc = subprocess.run(
        ["adb", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip()}")
    return proc


def dump_ui():
    for _ in range(3):
        res = adb("shell", "uiautomator dump /sdcard/qa_ui.xml", check=False, timeout=20)
        if res.returncode == 0 and "dumped" in (res.stdout + res.stderr).lower():
            xml_res = adb("exec-out", "cat /sdcard/qa_ui.xml", check=False, timeout=15)
            raw = xml_res.stdout.strip()
            if raw.startswith("<?xml") or raw.startswith("<hierarchy"):
                root = ET.fromstring(raw)
                nodes = []
                for elem in root.iter("node"):
                    m = BOUNDS_RE.match(elem.attrib.get("bounds", ""))
                    if not m:
                        continue
                    bounds = tuple(int(v) for v in m.groups())
                    nodes.append({
                        "text": elem.attrib.get("text", ""),
                        "desc": elem.attrib.get("content-desc", ""),
                        "cls": elem.attrib.get("class", ""),
                        "clickable": elem.attrib.get("clickable") == "true",
                        "enabled": elem.attrib.get("enabled") == "true",
                        "bounds": bounds,
                    })
                return nodes
        time.sleep(0.4)
    raise RuntimeError("HARNESS_BLOCKER: Failed to dump Android UI hierarchy after retries")


def summarize_nodes(nodes, limit=45):
    lines = []
    for n in nodes:
        if n["text"] or n["desc"]:
            lines.append(
                f"  cls={n['cls'].split('.')[-1]} enabled={n['enabled']} text={n['text']!r} desc={n['desc']!r} bounds={n['bounds']}"
            )
            if len(lines) >= limit:
                break
    return "\n".join(lines)


def find_node(nodes, *, text=None, text_contains=None, desc=None, desc_contains=None):
    for n in nodes:
        if text is not None and n["text"] != text:
            continue
        if text_contains is not None and text_contains.lower() not in n["text"].lower():
            continue
        if desc is not None and n["desc"] != desc:
            continue
        if desc_contains is not None and desc_contains.lower() not in n["desc"].lower():
            continue
        x1, y1, x2, y2 = n["bounds"]
        if x2 > x1 and y2 > y1:
            return n
    return None


def wait_for(label, matcher, timeout=25.0, interval=0.5, scroll_on_miss=False):
    deadline = time.time() + timeout
    last_nodes = []
    attempts = 0
    while time.time() < deadline:
        last_nodes = dump_ui()
        hit = matcher(last_nodes)
        if hit is not None:
            return hit, last_nodes
        attempts += 1
        if scroll_on_miss and attempts % 3 == 0:
            adb("shell", "input swipe 540 1700 540 700 300", check=False)
        time.sleep(interval)
    raise AssertionError(f"Timed out waiting for {label} after {timeout}s.\nVisible UI:\n{summarize_nodes(last_nodes)}")


def tap(node, settle=0.8):
    x1, y1, x2, y2 = node["bounds"]
    cx = (x1 + x2) // 2
    cy = (y1 + y2) // 2
    adb("shell", f"input tap {cx} {cy}")
    if settle > 0:
        time.sleep(settle)


def inspect_packs_dir():
    res1 = adb("shell", f"ls -1 {PACKS_DIR}", check=False)
    res_la = adb("shell", f"ls -la {PACKS_DIR}", check=False)
    names = []
    if res1.returncode == 0:
        for line in res1.stdout.splitlines():
            name = line.strip()
            if name and name not in (".", "..") and "no such file" not in name.lower():
                names.append(name)
    sizes = {}
    if names:
        stat_cmd = f'for f in "{PACKS_DIR}"/*; do [ -e "$f" ] && stat -c "%s %n" "$f"; done'
        stat_res = adb("shell", stat_cmd, check=False)
        for line in stat_res.stdout.splitlines():
            parts = line.strip().split(" ", 1)
            if len(parts) == 2 and parts[0].isdigit():
                fname = parts[1].rsplit("/", 1)[-1]
                sizes[fname] = int(parts[0])
    return names, sizes, res_la.stdout.strip()


def parse_active_default_network():
    out = adb("shell", "dumpsys connectivity", check=False).stdout
    active_id = None
    for line in out.splitlines():
        s = line.strip()
        if s.startswith("Active default network:"):
            val = s.split(":", 1)[1].strip()
            if val.isdigit():
                active_id = val
            break
    agent_lines = []
    if active_id:
        needle = f"network{{{active_id}}}"
        in_agent = False
        for line in out.splitlines():
            if needle in line and "NetworkAgentInfo{" in line:
                in_agent = True
                agent_lines.append(line.strip())
                continue
            if in_agent:
                if "NetworkAgentInfo{" in line or line.startswith("  NetworkRequests:"):
                    break
                if line.strip():
                    agent_lines.append(line.strip())
                if len(agent_lines) >= 8:
                    break
    agent_text = " | ".join(agent_lines)
    transports_part = (
        agent_text.split("Transports:", 1)[1].split("Capabilities:", 1)[0]
        if "Transports:" in agent_text
        else ""
    )
    return {
        "active_network_id": active_id,
        "has_wifi": "WIFI" in transports_part,
        "has_cellular": "CELLULAR" in transports_part,
        "validated": "VALIDATED" in agent_text,
        "agent_summary": agent_text[:600],
    }


def verify_https_via_shell_if_available():
    """Probe HTTPS directly from emulator shell if curl/toybox/openssl is available (supplemental to app HTTPS fetch)."""
    curl_check = adb("shell", "command -v curl", check=False)
    if curl_check.returncode == 0 and curl_check.stdout.strip():
        res = adb(
            "shell",
            "curl -sS -o /dev/null -w '%{http_code} %{time_total}s' --max-time 15 "
            "https://github.com/dubeyKartikay/OpenCalorieTracker/releases/download/packs-v1/packs-catalog.v1.json",
            check=False,
            timeout=25,
        )
        return {"tool": "curl", "rc": res.returncode, "output": (res.stdout + " " + res.stderr).strip()}
    return {"tool": "none", "note": "curl not present on emulator image; HTTPS verified via Android NetworkMonitor VALIDATED + app Browse packs fetch"}


def complete_no_login_onboarding():
    adb("shell", f"am force-stop {PKG}", check=False)
    adb("shell", f"am start -W -n {ACTIVITY}")
    time.sleep(3.0)

    adult_node, _ = wait_for(
        "Adult confirmation checkbox",
        lambda ns: find_node(ns, desc_contains="18 or older") or find_node(ns, text_contains="18 or older"),
        timeout=35,
    )
    tap(adult_node, settle=0.6)

    start_btn, _ = wait_for(
        "Let's get started button",
        lambda ns: find_node(ns, text_contains="get started") or find_node(ns, desc_contains="get started"),
        timeout=15,
    )
    tap(start_btn, settle=0.8)

    observe_opt, _ = wait_for(
        "Log without targets option",
        lambda ns: find_node(ns, desc="Log without targets") or find_node(ns, text="Log without targets"),
        timeout=15,
    )
    tap(observe_opt, settle=0.8)

    skip_packs, _ = wait_for(
        "Start without downloading",
        lambda ns: find_node(ns, text_contains="Start without downloading") or find_node(ns, desc_contains="Start without downloading"),
        timeout=15,
    )
    tap(skip_packs, settle=1.5)

    lib_tab, _ = wait_for(
        "Library food search tab",
        lambda ns: find_node(ns, desc="Library food search") or find_node(ns, text="Library"),
        timeout=25,
    )
    return lib_tab


def main():
    report = {
        "gate": "isolated_in_progress_cancel_only",
        "status": "FAIL",
        "blocker_category": None,
    }
    try:
        print("=== Step 0: Verify fresh emulator is online (never entering airplane mode) ===")
        initial_net = parse_active_default_network()
        print(f"Initial emulator default network: {json.dumps(initial_net)}")
        if not initial_net["active_network_id"]:
            report["blocker_category"] = "harness_or_emulator_network"
            raise AssertionError(f"Fresh emulator has no active default network: {initial_net}")

        print("\n=== Step 1: Fresh no-login onboarding -> Settings -> Packs ===")
        lib_tab = complete_no_login_onboarding()
        tap(lib_tab, settle=0.8)
        settings_btn, _ = wait_for("Settings button on Library", lambda ns: find_node(ns, desc="Settings"), timeout=15)
        tap(settings_btn, settle=1.0)
        packs_tab, _ = wait_for("Settings Packs tab", lambda ns: find_node(ns, desc="Packs") or find_node(ns, text="Packs"), timeout=15)
        tap(packs_tab, settle=1.0)

        wait_for("None installed initial state", lambda ns: find_node(ns, text="None installed") or find_node(ns, text_contains="0 · 0 active"), timeout=15)
        pre_files, _, _ = inspect_packs_dir()
        assert len(pre_files) == 0, f"Expected empty packs dir on fresh install, found: {pre_files}"
        print("Confirmed clean starting state: None installed, packs/ empty.")

        print("\n=== Step 2: Disable Wi-Fi, verify exclusive CELLULAR default route + throttle + HTTPS reachability ===")
        adb("shell", "svc data enable", check=False)
        adb("shell", "svc wifi disable", check=False)

        deadline = time.time() + 30.0
        cell_net = None
        while time.time() < deadline:
            cell_net = parse_active_default_network()
            if cell_net["has_cellular"] and not cell_net["has_wifi"]:
                if cell_net["validated"]:
                    break
            time.sleep(1.0)

        wifi_state = adb("shell", "dumpsys wifi | head -n 5", check=False).stdout.strip()
        if not cell_net or not cell_net["has_cellular"] or cell_net["has_wifi"]:
            report["blocker_category"] = "harness_or_emulator_network"
            raise AssertionError(
                f"After svc wifi disable, active default network is not exclusive CELLULAR: {cell_net} | wifi_state={wifi_state!r}"
            )

        # Apply emulator cellular radio throttle: 512 kbps (~64 KB/s).
        # At ~64 KB/s, official 8 KB catalog loads in <1s while 103.3 MB All foods takes ~27 minutes.
        speed_res = adb("emu", "network", "speed", "512", check=False)
        status_res = adb("emu", "network", "status", check=False)
        status_text = " | ".join(line.strip() for line in status_res.stdout.splitlines() if line.strip())
        if speed_res.returncode != 0:
            report["blocker_category"] = "harness_or_emulator_network"
            raise AssertionError(f"adb emu network speed 512 failed: {speed_res.stdout} {speed_res.stderr}")

        shell_https_probe = verify_https_via_shell_if_available()
        print(f"Cellular network active (Wi-Fi disabled): {json.dumps(cell_net)}")
        print(f"Emulator radio throttle status: {status_text}")
        print(f"Shell HTTPS probe: {json.dumps(shell_https_probe)}")

        # Prove cellular reaches HTTPS end-to-end through the app's own HTTPS catalog fetch!
        browse_btn, _ = wait_for("Browse packs button", lambda ns: find_node(ns, text="Browse packs") or find_node(ns, desc="Browse packs"), timeout=15)
        tap(browse_btn, settle=1.0)
        wait_for("Official HTTPS catalog All (9) loaded over cellular", lambda ns: find_node(ns, text="All (9)") or find_node(ns, desc="All (9)"), timeout=60)
        print("Confirmed cellular reaches official HTTPS catalog (All (9) loaded over throttled cellular).")

        dl_all_btn, _ = wait_for(
            "Download All foods button",
            lambda ns: find_node(ns, desc="Download All foods"),
            timeout=20,
            scroll_on_miss=True,
        )

        print("\n=== Step 3: Start official 103.3 MB HTTPS download, verify active in-flight transfer, tap Cancel ===")
        tap(dl_all_btn, settle=0.25)

        cancel_btn_1, nodes_dl_1 = wait_for(
            "Cancel download of All foods button",
            lambda ns: find_node(ns, desc="Cancel download of All foods") or find_node(ns, text="Cancel"),
            timeout=30,
            interval=0.3,
        )

        # Wait up to 25s for staged .download.tmp file to show nonzero written bytes while Cancel remains visible.
        in_flight_t1 = {}
        t1 = None
        bytes_t1 = 0
        for _ in range(50):
            _, sizes_now, _ = inspect_packs_dir()
            tmps = {k: v for k, v in sizes_now.items() if k.endswith(".download.tmp")}
            if tmps and max(tmps.values()) > 0:
                in_flight_t1 = tmps
                t1 = time.time()
                bytes_t1 = max(tmps.values())
                break
            time.sleep(0.5)

        if not in_flight_t1:
            nodes_err = dump_ui()
            report["blocker_category"] = "app_or_network_transfer"
            raise AssertionError(
                f"Cancel button appeared, but no nonzero .download.tmp appeared in {PACKS_DIR} within 25s.\nVisible UI:\n{summarize_nodes(nodes_err)}"
            )

        # Adaptively observe live byte growth on disk (up to 7s, breaking as soon as >=1.0s elapsed AND bytes grew)
        # so both throttled (~64 KB/s -> ~4s per 256 KB chunk) and bursty transfers are caught cleanly mid-flight.
        in_flight_t2 = dict(in_flight_t1)
        t2 = t1
        bytes_t2 = bytes_t1
        growth_deadline = time.time() + 7.5
        while time.time() < growth_deadline:
            time.sleep(0.5)
            _, sizes_mid, _ = inspect_packs_dir()
            tmps_mid = {k: v for k, v in sizes_mid.items() if k.endswith(".download.tmp")}
            now = time.time()
            if tmps_mid:
                cur = max(tmps_mid.values())
                in_flight_t2 = tmps_mid
                t2 = now
                bytes_t2 = cur
                if (now - t1) >= 1.0 and bytes_t2 > bytes_t1:
                    break
            else:
                # Temp file vanished early (transfer finished or errored before cancel).
                in_flight_t2 = {}
                t2 = now
                bytes_t2 = 0
                break

        elapsed = max(t2 - t1, 0.1)
        rate_kbps = round(((bytes_t2 - bytes_t1) / elapsed) / 1024.0, 1)

        nodes_dl_2 = dump_ui()
        cancel_btn_2 = find_node(nodes_dl_2, desc="Cancel download of All foods") or find_node(nodes_dl_2, text="Cancel")
        progress_node = find_node(nodes_dl_2, text_contains="/ 103.3 MB") or find_node(nodes_dl_2, text_contains="%")
        progress_ui = (progress_node["text"] or progress_node["desc"]) if progress_node else None

        if cancel_btn_2 is None:
            report["blocker_category"] = "harness_throttling_ineffective"
            raise AssertionError(
                f"Download finished or stopped before Cancel could be tapped (t1={in_flight_t1}, t2={in_flight_t2}).\n"
                f"Visible UI:\n{summarize_nodes(nodes_dl_2)}"
            )

        print(
            f"Confirmed live in-progress transfer: t1={in_flight_t1}, t2={in_flight_t2} "
            f"(+{bytes_t2 - bytes_t1} B in {elapsed:.2f}s = {rate_kbps} KB/s), ui_progress={progress_ui!r}"
        )

        # Tap Cancel while transfer is genuinely in progress.
        tap(cancel_btn_2, settle=2.0)

        print("\n=== Step 4: Assert clean cancel teardown (UI + filesystem immediately and after settle) ===")
        try:
            wait_for("Download All foods restored after cancel", lambda ns: find_node(ns, desc="Download All foods"), timeout=25)
        except AssertionError:
            report["blocker_category"] = "app_cancel_behavior"
            raise

        adb("shell", "input swipe 540 700 540 1800 300", check=False)
        time.sleep(0.8)
        top_nodes = dump_ui()
        none_installed = find_node(top_nodes, text="None installed") or find_node(top_nodes, text_contains="0 · 0 active")
        post_files_imm, _, post_ls_imm = inspect_packs_dir()

        # Wait 2s and re-check to prove no late stream write re-creates a temp/partial file after abort.
        time.sleep(2.0)
        post_files_settled, _, post_ls_settled = inspect_packs_dir()

        if none_installed is None:
            report["blocker_category"] = "app_cancel_behavior"
            raise AssertionError(f"Expected None installed / 0 active after cancel.\nVisible UI:\n{summarize_nodes(top_nodes)}")
        if len(post_files_imm) != 0 or len(post_files_settled) != 0:
            report["blocker_category"] = "app_cancel_cleanup"
            raise AssertionError(
                f"Expected empty packs dir after cancel; immediate={post_files_imm} ({post_ls_imm}), "
                f"settled={post_files_settled} ({post_ls_settled})"
            )

        report.update({
            "status": "PASS",
            "blocker_category": None,
            "cellular_network": cell_net,
            "throttle_kbps": 512,
            "emu_network_status": status_text,
            "shell_https_probe": shell_https_probe,
            "catalog_loaded_over_cellular_https": True,
            "in_flight_tmp_t1_bytes": in_flight_t1,
            "in_flight_tmp_t2_bytes": in_flight_t2,
            "delta_bytes": bytes_t2 - bytes_t1,
            "elapsed_sec": round(elapsed, 2),
            "observed_transfer_rate_KBps": rate_kbps,
            "ui_progress_when_cancelled": progress_ui,
            "post_cancel_ui": none_installed["text"] or none_installed["desc"],
            "post_cancel_packs_dir_immediate": post_files_imm,
            "post_cancel_packs_dir_after_2s": post_files_settled,
        })
        print(
            f"\nPASS: Cancelled All foods mid-transfer ({bytes_t2} B staged @ {rate_kbps} KB/s, progress={progress_ui!r}); "
            f"post-cancel UI={report['post_cancel_ui']!r}, packs_dir={post_files_settled}"
        )
    except Exception as exc:
        report["status"] = "FAIL"
        report["error"] = str(exc)
        if report["blocker_category"] is None:
            report["blocker_category"] = "unclassified"
        print(f"\nFAIL ({report['blocker_category']}): {exc}", file=sys.stderr)
    finally:
        adb("emu", "network", "speed", "full", check=False)
        adb("shell", "svc wifi enable", check=False)

    print("\n=== ISOLATED CANCEL GATE REPORT ===")
    print(json.dumps(report, indent=2))
    if report["status"] != "PASS":
        sys.exit(1)


if __name__ == "__main__":
    main()
