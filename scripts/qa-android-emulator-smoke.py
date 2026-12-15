#!/usr/bin/env python3
"""
Disposable Android API 35+ emulator verification harness for the combined
PR #23 (Settings -> Data privacy policy link) + PR #24 (HTTPS-only packs) candidate.

Exercises the real test-signed APK through user-facing entry points:
1. No-login onboarding -> Settings -> Data -> Privacy Policy intent to approved URL.
2. Settings -> Packs -> Source -> user-input HTTP rejection (harmless fixture).
3. Settings -> Packs -> Browse official HTTPS catalog -> Cancel mid-download leaves no partial pack/tmp.
4. Settings -> Packs -> Download official pack over HTTPS -> disable network -> offline Library search.
"""

import json
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PKG = "org.opencalorietracker.app"
ACTIVITY = f"{PKG}/.MainActivity"
PRIVACY_URL = "https://dubeykartikay.com/opencalorietracker/privacy/"
HTTP_FIXTURE_URL = "http://192.168.1.50:8787/packs-catalog.v1.json"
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
    # Use file dump on /sdcard for maximum stability across Android 15 uiautomator builds.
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
                        "focused": elem.attrib.get("focused") == "true",
                        "bounds": bounds,
                    })
                return nodes
        time.sleep(0.5)
    raise RuntimeError("Failed to dump Android UI hierarchy after retries")


def summarize_nodes(nodes, limit=40):
    lines = []
    for n in nodes:
        if n["text"] or n["desc"]:
            lines.append(
                f"  cls={n['cls'].split('.')[-1]} enabled={n['enabled']} text={n['text']!r} desc={n['desc']!r} bounds={n['bounds']}"
            )
            if len(lines) >= limit:
                break
    return "\n".join(lines)


def find_node(nodes, *, text=None, text_contains=None, desc=None, desc_contains=None, cls_contains=None):
    for n in nodes:
        if cls_contains and cls_contains not in n["cls"]:
            continue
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


def hide_keyboard_if_open():
    im = adb("shell", "dumpsys input_method", check=False).stdout
    if "mInputShown=true" in im:
        adb("shell", "input keyevent 4", check=False)
        time.sleep(0.5)


def clear_and_type(node, value):
    tap(node, settle=0.6)
    # Try Ctrl+A + Del (supported on Android 15 via input keycombination)
    adb("shell", "input keycombination 113 29", check=False)
    adb("shell", "input keyevent 67", check=False)
    time.sleep(0.3)
    # Verify whether field still has text; if so, move to end and backspace cleanly.
    nodes = dump_ui()
    refreshed = find_node(nodes, desc=node["desc"]) if node["desc"] else None
    if refreshed and refreshed["text"] and not refreshed["text"].startswith("https://…"):
        adb("shell", "input keyevent 123", check=False)
        count = min(len(refreshed["text"]) + 5, 160)
        # Batch KEYCODE_DEL in chunks of 25
        for _ in range(0, count, 25):
            keys = " ".join(["67"] * 25)
            adb("shell", f"input keyevent {keys}", check=False)
        time.sleep(0.3)
    adb("shell", "input", "text", value)
    time.sleep(0.5)


def list_packs_dir():
    res1 = adb("shell", f"ls -1 {PACKS_DIR}", check=False)
    res_la = adb("shell", f"ls -la {PACKS_DIR}", check=False)
    names = []
    if res1.returncode == 0:
        for line in res1.stdout.splitlines():
            name = line.strip()
            if name and name not in (".", "..") and "no such file" not in name.lower():
                names.append(name)
    return names, res_la.stdout.strip()


def main():
    results = {}

    print("=== Step 0: Launch fresh app and complete no-login onboarding ===")
    adb("shell", f"am force-stop {PKG}", check=False)
    adb("shell", f"am start -W -n {ACTIVITY}")
    time.sleep(3)

    adult_node, _ = wait_for("Adult confirmation checkbox", lambda ns: find_node(ns, desc_contains="18 or older") or find_node(ns, text_contains="18 or older"), timeout=35)
    tap(adult_node, settle=0.6)

    start_btn, _ = wait_for("Let's get started button", lambda ns: find_node(ns, text_contains="get started") or find_node(ns, desc_contains="get started"), timeout=15)
    tap(start_btn, settle=0.8)

    observe_opt, _ = wait_for("Log without targets option", lambda ns: find_node(ns, desc="Log without targets") or find_node(ns, text="Log without targets"), timeout=15)
    tap(observe_opt, settle=0.8)

    skip_packs, _ = wait_for("Start without downloading", lambda ns: find_node(ns, text_contains="Start without downloading") or find_node(ns, desc_contains="Start without downloading"), timeout=15)
    tap(skip_packs, settle=1.5)

    lib_tab, _ = wait_for("Library food search tab", lambda ns: find_node(ns, desc="Library food search") or find_node(ns, text="Library"), timeout=25)
    print("PASS Step 0: No-login onboarding completed cleanly.")

    print("\n=== Case 1: No-login Settings -> Data Privacy Policy intent ===")
    tap(lib_tab, settle=1.0)
    settings_btn, _ = wait_for("Settings button on Library", lambda ns: find_node(ns, desc="Settings"), timeout=15)
    tap(settings_btn, settle=1.0)

    data_tab, _ = wait_for("Settings Data tab", lambda ns: find_node(ns, desc="Data") or find_node(ns, text="Data"), timeout=15)
    tap(data_tab, settle=1.0)

    privacy_link, _ = wait_for("Privacy Policy link on Connections", lambda ns: find_node(ns, text="Privacy Policy") or find_node(ns, desc_contains="Privacy Policy"), timeout=15)
    backups_tab, _ = wait_for("Backups sub-tab", lambda ns: find_node(ns, text="Backups") or find_node(ns, desc="Backups"), timeout=10)
    tap(backups_tab, settle=0.8)
    privacy_link_backups, _ = wait_for("Privacy Policy link on Backups", lambda ns: find_node(ns, text="Privacy Policy") or find_node(ns, desc_contains="Privacy Policy"), timeout=10)

    adb("logcat", "-c", check=False)
    tap(privacy_link_backups, settle=2.5)

    intent_log_line = None
    full_url_line = None
    focus_line = ""
    for _ in range(14):
        lc = adb("logcat", "-d", check=False).stdout
        for line in lc.splitlines():
            if "android.intent.action.VIEW" in line and ("dubeykartikay.com" in line or PRIVACY_URL in line):
                intent_log_line = line.strip()
                if PRIVACY_URL in line:
                    full_url_line = line.strip()
                break
        if not full_url_line:
            for dump_cmd in (
                "dumpsys activity activities",
                "dumpsys activity recents",
                "dumpsys activity -p com.android.chrome",
                "dumpsys activity intents",
            ):
                dump_out = adb("shell", dump_cmd, check=False).stdout
                for line in dump_out.splitlines():
                    if PRIVACY_URL in line:
                        full_url_line = f"[{dump_cmd}] {line.strip()}"
                        break
                if full_url_line:
                    break
        if intent_log_line and full_url_line:
            break
        time.sleep(0.5)

    focus_out = adb("shell", "dumpsys window", check=False).stdout
    for line in focus_out.splitlines():
        if "mCurrentFocus" in line or "mFocusedApp" in line:
            focus_line += line.strip() + " | "

    if not intent_log_line and not full_url_line:
        raise AssertionError(f"Expected Android ACTION_VIEW intent to {PRIVACY_URL}; focus={focus_line}")
    if not full_url_line:
        raise AssertionError(
            f"Saw ACTION_VIEW log ({intent_log_line}) but could not verify full unredacted URL {PRIVACY_URL} in dumpsys/logcat; focus={focus_line}"
        )
    results["privacy_policy_intent"] = {
        "status": "PASS",
        "url": PRIVACY_URL,
        "intent_log": intent_log_line,
        "full_url_evidence": full_url_line,
        "focused_window": focus_line.strip(" | "),
    }
    print(f"PASS Case 1: full_url={full_url_line}")
    if intent_log_line:
        print(f"             logcat={intent_log_line}")

    # Return to OpenCalorieTracker Settings
    adb("shell", f"am start -W -n {ACTIVITY}")
    time.sleep(1.5)
    nodes_back = dump_ui()
    packs_tab = find_node(nodes_back, desc="Packs") or find_node(nodes_back, text="Packs")
    if packs_tab is None:
        lib_again = find_node(nodes_back, desc="Library food search")
        if lib_again:
            tap(lib_again, settle=1.0)
            settings_again, _ = wait_for("Settings button on Library", lambda ns: find_node(ns, desc="Settings"), timeout=15)
            tap(settings_again, settle=1.0)
        packs_tab, _ = wait_for("Settings Packs tab", lambda ns: find_node(ns, desc="Packs") or find_node(ns, text="Packs"), timeout=20)
    tap(packs_tab, settle=1.0)

    print("\n=== Case 2: User-input HTTP rejection (harmless fixture) ===")
    source_btn, _ = wait_for("Source button", lambda ns: find_node(ns, text="Source") or find_node(ns, desc="Source"), timeout=15)
    tap(source_btn, settle=0.8)

    url_input, _ = wait_for("Custom catalog address input", lambda ns: find_node(ns, desc="Custom catalog address") or find_node(ns, cls_contains="EditText"), timeout=15)
    clear_and_type(url_input, HTTP_FIXTURE_URL)
    hide_keyboard_if_open()

    save_btn, _ = wait_for("Save source button", lambda ns: find_node(ns, text="Save source") or find_node(ns, desc="Save source"), timeout=10)
    tap(save_btn, settle=1.0)

    https_err, nodes_after_http = wait_for(
        "HTTPS-required error message",
        lambda ns: find_node(ns, text_contains="Custom food pack catalogs require HTTPS") or find_node(ns, desc_contains="Custom food pack catalogs require HTTPS"),
        timeout=15,
    )
    reset_btn = find_node(nodes_after_http, desc="Reset default") or find_node(nodes_after_http, text="Reset default")
    github_host = find_node(nodes_after_http, text="github.com")
    assert github_host is not None, "Expected catalog host to remain github.com after HTTP rejection"
    results["http_user_input_rejection"] = {
        "status": "PASS",
        "fixture_url": HTTP_FIXTURE_URL,
        "error_shown": https_err["text"] or https_err["desc"],
        "reset_default_enabled": reset_btn["enabled"] if reset_btn else None,
        "host_preserved": github_host["text"],
    }
    print(f"PASS Case 2: Rejected {HTTP_FIXTURE_URL} with {results['http_user_input_rejection']['error_shown']!r}")

    hide_btn, _ = wait_for("Hide button", lambda ns: find_node(ns, text="Hide") or find_node(ns, desc="Hide"), timeout=10)
    tap(hide_btn, settle=0.8)

    print("\n=== Case 3: Official HTTPS catalog load & Cancel mid-download leaves no partial pack ===")
    browse_btn, _ = wait_for("Browse packs button", lambda ns: find_node(ns, text="Browse packs") or find_node(ns, desc="Browse packs"), timeout=15)
    tap(browse_btn, settle=1.0)

    all9_btn, _ = wait_for("Official catalog All (9) pill", lambda ns: find_node(ns, text="All (9)") or find_node(ns, desc="All (9)"), timeout=60)
    print("Official HTTPS catalog loaded (All (9) visible).")

    dl_all_btn, _ = wait_for(
        "Download All foods button",
        lambda ns: find_node(ns, desc="Download All foods"),
        timeout=20,
        scroll_on_miss=True,
    )
    # Temporarily throttle emulator network so the 108 MB All foods download stays mid-flight long enough to cancel deterministically.
    throttle_res = adb("emu", "network", "speed", "2048", check=False)
    print(f"Applied temporary Case 3 network throttle (2048 kbps): rc={throttle_res.returncode} {throttle_res.stdout.strip()}")
    try:
        tap(dl_all_btn, settle=0.2)

        cancel_btn, nodes_downloading = wait_for(
            "Cancel download of All foods button",
            lambda ns: find_node(ns, desc="Cancel download of All foods") or find_node(ns, text="Cancel"),
            timeout=25,
            interval=0.25,
        )
        tap(cancel_btn, settle=2.0)
    finally:
        unthrottle_res = adb("emu", "network", "speed", "full", check=False)
        print(f"Restored full emulator network speed: rc={unthrottle_res.returncode} {unthrottle_res.stdout.strip()}")

    # Confirm download button returns and no pack is installed.
    _, nodes_after_cancel = wait_for(
        "Download All foods restored after cancel",
        lambda ns: find_node(ns, desc="Download All foods"),
        timeout=20,
    )
    # Scroll back to top to check INSTALLED header
    adb("shell", "input swipe 540 700 540 1800 300", check=False)
    time.sleep(0.8)
    top_nodes = dump_ui()
    none_installed = find_node(top_nodes, text="None installed") or find_node(top_nodes, text_contains="0 · 0 active")
    pack_files_after_cancel, ls_after_cancel = list_packs_dir()
    tmp_files = [f for f in pack_files_after_cancel if f.endswith(".download.tmp")]
    sqlite_files = [f for f in pack_files_after_cancel if f.endswith(".octpack.sqlite")]
    assert none_installed is not None, f"Expected None installed / 0 active after cancel.\n{summarize_nodes(top_nodes)}"
    assert len(tmp_files) == 0, f"Found leftover .download.tmp files after cancel: {tmp_files}"
    assert len(sqlite_files) == 0, f"Found partial .octpack.sqlite files after cancel: {sqlite_files}"

    results["cancel_leaves_no_partial_pack"] = {
        "status": "PASS",
        "ui_state": none_installed["text"] or none_installed["desc"],
        "packs_dir_files": pack_files_after_cancel,
    }
    print(f"PASS Case 3: Cancelled All foods download; UI={results['cancel_leaves_no_partial_pack']['ui_state']!r}, packs_dir={pack_files_after_cancel}")

    print("\n=== Case 4: Official HTTPS pack download -> actual offline search ===")
    rest_filter, _ = wait_for("Restaurants filter pill", lambda ns: find_node(ns, text="Restaurants") or find_node(ns, desc="Restaurants"), timeout=15)
    tap(rest_filter, settle=0.8)

    dl_rest_btn, _ = wait_for(
        "Download Restaurants in India button",
        lambda ns: find_node(ns, desc="Download Restaurants in India"),
        timeout=20,
        scroll_on_miss=True,
    )
    tap(dl_rest_btn, settle=1.0)

    # Wait for Restaurants in India to finish downloading, verifying SHA-256, and mounting.
    installed_hit, nodes_after_install = wait_for(
        "Restaurants in India installed",
        lambda ns: find_node(ns, text_contains="1 active") or find_node(ns, desc_contains="Remove Restaurants in India") or find_node(ns, text="Installed"),
        timeout=120,
        interval=1.5,
    )
    pack_files_after_install, _ = list_packs_dir()
    tmp_after_install = [f for f in pack_files_after_install if f.endswith(".download.tmp")]
    sqlite_after_install = [f for f in pack_files_after_install if f.endswith(".octpack.sqlite")]
    assert len(tmp_after_install) == 0, f"Leftover temp files after install: {tmp_after_install}"
    assert len(sqlite_after_install) == 1, f"Expected 1 installed pack file, got: {pack_files_after_install}"
    print(f"Restaurants in India installed over HTTPS; packs_dir={pack_files_after_install}")

    # Cut network completely for actual offline search
    adb("shell", "svc wifi disable", check=False)
    adb("shell", "svc data disable", check=False)
    adb("shell", "cmd connectivity airplane-mode enable", check=False)
    adb("shell", "settings put global airplane_mode_on 1", check=False)
    adb("shell", "am broadcast -a android.intent.action.AIRPLANE_MODE --ez state true", check=False)
    time.sleep(2.0)

    ping_res = adb("shell", "ping -c 1 -W 2 1.1.1.1", check=False)
    assert ping_res.returncode != 0, f"Expected emulator to be offline, but ping succeeded: {ping_res.stdout}"
    print(f"Confirmed offline (ping exit={ping_res.returncode}).")

    # Navigate back from Settings to Library
    back_btn, _ = wait_for("Settings Back button", lambda ns: find_node(ns, desc="Back"), timeout=15)
    tap(back_btn, settle=1.2)

    search_input, _ = wait_for("Search library input", lambda ns: find_node(ns, desc="Search library") or find_node(ns, text="Search"), timeout=20)
    tap(search_input, settle=0.5)
    adb("shell", "input text mcspicy")
    time.sleep(1.0)
    hide_keyboard_if_open()

    match_node, search_nodes = wait_for(
        "Offline McSpicy search result",
        lambda ns: find_node(ns, text_contains="McSpicy") or find_node(ns, desc_contains="McSpicy"),
        timeout=20,
    )
    matched_texts = [
        n["text"] or n["desc"]
        for n in search_nodes
        if "mcspicy" in (n["text"] + " " + n["desc"]).lower()
    ][:5]

    results["official_https_install_and_offline_search"] = {
        "status": "PASS",
        "installed_pack_files": pack_files_after_install,
        "offline_ping_exit_code": ping_res.returncode,
        "query": "mcspicy",
        "matched_results": matched_texts,
    }
    print(f"PASS Case 4: Offline search returned {matched_texts}")

    print("\n=== ALL ANDROID EMULATOR QA CASES PASSED ===")
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"\nQA HARNESS FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
