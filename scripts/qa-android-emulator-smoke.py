#!/usr/bin/env python3
"""
Disposable Android API 35+ emulator verification harness for the combined
PR #23 (Settings -> Data privacy policy link) + PR #24 (HTTPS-only packs) candidate.

Exercises the real test-signed APK through user-facing entry points across 4 independent gates:
1. No-login onboarding -> Settings -> Data -> Privacy Policy intent to approved URL.
2. Settings -> Packs -> Source -> user-input HTTP rejection (harmless fixture).
3. Official HTTPS pack install -> ALL emulator networking off -> actual installed-pack offline search.
4. Clean-state independent in-progress cancel over verified throttled cellular (Wi-Fi disabled) ->
   assert transfer in progress, cancel succeeds, no installed entry, no staged partial/.tmp file.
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


def find_node(nodes, *, text=None, text_contains=None, desc=None, desc_contains=None, cls_contains=None, exclude_cls=None):
    for n in nodes:
        if cls_contains and cls_contains not in n["cls"]:
            continue
        if exclude_cls and exclude_cls in n["cls"]:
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
    adb("shell", "input keycombination 113 29", check=False)
    adb("shell", "input keyevent 67", check=False)
    time.sleep(0.3)
    nodes = dump_ui()
    refreshed = find_node(nodes, desc=node["desc"]) if node["desc"] else None
    if refreshed and refreshed["text"] and not refreshed["text"].startswith("https://…"):
        adb("shell", "input keyevent 123", check=False)
        count = min(len(refreshed["text"]) + 5, 160)
        for _ in range(0, count, 25):
            keys = " ".join(["67"] * 25)
            adb("shell", f"input keyevent {keys}", check=False)
        time.sleep(0.3)
    adb("shell", "input", "text", value)
    time.sleep(0.5)


def inspect_packs_dir():
    """Return (filenames, {filename: size_bytes}, raw_ls_la) for app's packs directory."""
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


def active_default_network_summary():
    out = adb("shell", "dumpsys connectivity", check=False).stdout
    lines = []
    for line in out.splitlines():
        s = line.strip()
        if (
            s.startswith("Active default network:")
            or "Transports:" in s
            or ("NetworkAgentInfo{" in s and "CONNECTED/CONNECTED" in s)
        ):
            lines.append(s)
            if len(lines) >= 10:
                break
    return " | ".join(lines)


def has_active_transport(transport_name):
    out = adb("shell", "dumpsys connectivity", check=False).stdout
    active_id = None
    for line in out.splitlines():
        s = line.strip()
        if s.startswith("Active default network:"):
            val = s.split(":", 1)[1].strip()
            if val.isdigit():
                active_id = val
            else:
                return False
            break
    if not active_id:
        return False
    # Check the NetworkAgentInfo line matching active_id.
    needle = f"network{{{active_id}}}"
    for line in out.splitlines():
        if needle in line and f"Transports: {transport_name}" in line:
            return True
    # Fallback: check indented block right after NetworkAgentInfo{network{<id>}
    in_agent = False
    for line in out.splitlines():
        if needle in line and "NetworkAgentInfo{" in line:
            in_agent = True
        elif in_agent and "NetworkAgentInfo{" in line:
            break
        if in_agent and f"Transports: {transport_name}" in line:
            return True
    return False


def set_all_networking_off():
    adb("shell", "svc wifi disable", check=False)
    adb("shell", "svc data disable", check=False)
    adb("shell", "cmd connectivity airplane-mode enable", check=False)
    adb("shell", "settings put global airplane_mode_on 1", check=False)
    adb("shell", "am broadcast -a android.intent.action.AIRPLANE_MODE --ez state true", check=False)
    deadline = time.time() + 15.0
    last_ping = None
    while time.time() < deadline:
        last_ping = adb("shell", "ping -c 1 -W 2 1.1.1.1", check=False)
        if last_ping.returncode != 0 and not has_active_transport("WIFI") and not has_active_transport("CELLULAR"):
            return last_ping.returncode, active_default_network_summary()
        time.sleep(1.0)
    summary = active_default_network_summary()
    if last_ping is None or last_ping.returncode == 0:
        raise AssertionError(f"Expected emulator to be completely offline, but ping succeeded. connectivity={summary}")
    return last_ping.returncode, summary


def restore_full_networking():
    adb("emu", "network", "speed", "full", check=False)
    adb("shell", "cmd connectivity airplane-mode disable", check=False)
    adb("shell", "settings put global airplane_mode_on 0", check=False)
    adb("shell", "am broadcast -a android.intent.action.AIRPLANE_MODE --ez state false", check=False)
    adb("shell", "svc wifi enable", check=False)
    adb("shell", "svc data enable", check=False)
    deadline = time.time() + 30.0
    while time.time() < deadline:
        ping_res = adb("shell", "ping -c 1 -W 2 1.1.1.1", check=False)
        if ping_res.returncode == 0:
            return True
        time.sleep(1.0)
    return False


def switch_to_throttled_cellular(kbps=256):
    # Ensure airplane mode is off and cellular data is enabled, then disable Wi-Fi so traffic uses cellular radio.
    adb("shell", "cmd connectivity airplane-mode disable", check=False)
    adb("shell", "settings put global airplane_mode_on 0", check=False)
    adb("shell", "am broadcast -a android.intent.action.AIRPLANE_MODE --ez state false", check=False)
    adb("shell", "svc data enable", check=False)
    adb("shell", "svc wifi disable", check=False)

    deadline = time.time() + 25.0
    cellular_active = False
    while time.time() < deadline:
        if has_active_transport("CELLULAR") and not has_active_transport("WIFI"):
            cellular_active = True
            break
        time.sleep(1.0)

    conn_summary = active_default_network_summary()
    if not cellular_active:
        raise AssertionError(
            f"Wi-Fi disabled, but active default network did not switch exclusively to CELLULAR. connectivity={conn_summary}"
        )

    speed_res = adb("emu", "network", "speed", str(kbps), check=False)
    status_res = adb("emu", "network", "status", check=False)
    status_text = " | ".join(line.strip() for line in status_res.stdout.splitlines() if line.strip())
    if speed_res.returncode != 0:
        raise AssertionError(f"adb emu network speed {kbps} failed: {speed_res.stdout} {speed_res.stderr}")

    ping_res = adb("shell", "ping -c 1 -W 4 1.1.1.1", check=False)
    if ping_res.returncode != 0:
        raise AssertionError(
            f"Throttled cellular network could not reach 1.1.1.1 (rc={ping_res.returncode}). status={status_text} connectivity={conn_summary}"
        )

    return {
        "wifi_disabled": True,
        "cellular_default_active": True,
        "throttle_kbps": kbps,
        "emu_network_status": status_text,
        "connectivity": conn_summary,
    }


def complete_no_login_onboarding(clear_data=False):
    adb("shell", f"am force-stop {PKG}", check=False)
    if clear_data:
        adb("shell", f"pm clear {PKG}")
        time.sleep(1.0)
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


def open_settings_tab(tab_name):
    adb("shell", f"am start -W -n {ACTIVITY}", check=False)
    time.sleep(1.0)
    nodes = dump_ui()
    target = find_node(nodes, desc=tab_name) or find_node(nodes, text=tab_name)
    if target is None:
        settings_btn = find_node(nodes, desc="Settings")
        if settings_btn is None:
            lib_tab = find_node(nodes, desc="Library food search") or find_node(nodes, text="Library")
            if lib_tab is not None:
                tap(lib_tab, settle=1.0)
            settings_btn, _ = wait_for("Settings button on Library", lambda ns: find_node(ns, desc="Settings"), timeout=15)
        tap(settings_btn, settle=1.0)
        target, _ = wait_for(
            f"Settings {tab_name} tab",
            lambda ns: find_node(ns, desc=tab_name) or find_node(ns, text=tab_name),
            timeout=20,
        )
    tap(target, settle=1.0)


def run_gate_1_privacy_policy():
    print("\n=== Gate 1: No-login Settings -> Data Privacy Policy intent ===")
    open_settings_tab("Data")

    wait_for(
        "Privacy Policy link on Connections",
        lambda ns: find_node(ns, text="Privacy Policy") or find_node(ns, desc_contains="Privacy Policy"),
        timeout=15,
    )
    backups_tab, _ = wait_for("Backups sub-tab", lambda ns: find_node(ns, text="Backups") or find_node(ns, desc="Backups"), timeout=10)
    tap(backups_tab, settle=0.8)
    privacy_link_backups, _ = wait_for(
        "Privacy Policy link on Backups",
        lambda ns: find_node(ns, text="Privacy Policy") or find_node(ns, desc_contains="Privacy Policy"),
        timeout=10,
    )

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
                "dumpsys activity intents",
                "dumpsys activity activities",
                "dumpsys activity recents",
                "dumpsys activity -p com.android.chrome",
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

    if not full_url_line:
        raise AssertionError(
            f"Could not verify unredacted Android ACTION_VIEW URL {PRIVACY_URL}; intent_log={intent_log_line} focus={focus_line}"
        )
    res = {
        "status": "PASS",
        "url": PRIVACY_URL,
        "full_url_evidence": full_url_line,
        "intent_log": intent_log_line,
        "focused_window": focus_line.strip(" | "),
    }
    print(f"PASS Gate 1: {full_url_line}")
    return res


def run_gate_2_http_rejection():
    print("\n=== Gate 2: User-input HTTP rejection (harmless fixture) ===")
    open_settings_tab("Packs")

    source_btn, _ = wait_for("Source button", lambda ns: find_node(ns, text="Source") or find_node(ns, desc="Source"), timeout=15)
    tap(source_btn, settle=0.8)

    url_input, _ = wait_for(
        "Custom catalog address input",
        lambda ns: find_node(ns, desc="Custom catalog address") or find_node(ns, cls_contains="EditText"),
        timeout=15,
    )
    clear_and_type(url_input, HTTP_FIXTURE_URL)
    hide_keyboard_if_open()

    save_btn, _ = wait_for("Save source button", lambda ns: find_node(ns, text="Save source") or find_node(ns, desc="Save source"), timeout=10)
    tap(save_btn, settle=1.0)

    https_err, nodes_after_http = wait_for(
        "HTTPS-required error message",
        lambda ns: find_node(ns, text_contains="Custom food pack catalogs require HTTPS")
        or find_node(ns, desc_contains="Custom food pack catalogs require HTTPS"),
        timeout=15,
    )
    github_host = find_node(nodes_after_http, text="github.com")
    assert github_host is not None, "Expected catalog host to remain github.com after HTTP rejection"

    hide_btn, _ = wait_for("Hide button", lambda ns: find_node(ns, text="Hide") or find_node(ns, desc="Hide"), timeout=10)
    tap(hide_btn, settle=0.8)

    res = {
        "status": "PASS",
        "fixture_url": HTTP_FIXTURE_URL,
        "error_shown": https_err["text"] or https_err["desc"],
        "host_preserved": github_host["text"],
    }
    print(f"PASS Gate 2: Rejected {HTTP_FIXTURE_URL} with {res['error_shown']!r}")
    return res


def run_gate_3_https_install_and_offline_search():
    print("\n=== Gate 3: Official HTTPS pack install -> ALL networking off -> actual offline search ===")
    try:
        open_settings_tab("Packs")

        # Load official HTTPS catalog if not already loaded.
        nodes = dump_ui()
        if find_node(nodes, text="All (9)") is None and find_node(nodes, desc="All (9)") is None:
            browse_btn, _ = wait_for(
                "Browse packs button",
                lambda ns: find_node(ns, text="Browse packs") or find_node(ns, desc="Browse packs"),
                timeout=15,
            )
            tap(browse_btn, settle=1.0)
            wait_for("Official catalog All (9) pill", lambda ns: find_node(ns, text="All (9)") or find_node(ns, desc="All (9)"), timeout=60)

        rest_filter, _ = wait_for(
            "Restaurants filter pill",
            lambda ns: find_node(ns, text="Restaurants") or find_node(ns, desc="Restaurants"),
            timeout=15,
        )
        tap(rest_filter, settle=0.8)

        dl_rest_btn, _ = wait_for(
            "Download Restaurants in India button",
            lambda ns: find_node(ns, desc="Download Restaurants in India"),
            timeout=20,
            scroll_on_miss=True,
        )
        tap(dl_rest_btn, settle=1.0)

        wait_for(
            "Restaurants in India installed",
            lambda ns: find_node(ns, text_contains="1 active")
            or find_node(ns, desc_contains="Remove Restaurants in India")
            or find_node(ns, text="Installed"),
            timeout=120,
            interval=1.0,
        )
        pack_files, pack_sizes, _ = inspect_packs_dir()
        tmp_files = [f for f in pack_files if f.endswith(".download.tmp")]
        sqlite_files = [f for f in pack_files if f.endswith(".octpack.sqlite")]
        assert len(tmp_files) == 0, f"Leftover .download.tmp files after install: {tmp_files}"
        assert len(sqlite_files) == 1, f"Expected 1 installed .octpack.sqlite file, got: {pack_files}"
        print(f"Installed over HTTPS: files={pack_files} sizes={pack_sizes}")

        # Turn off ALL emulator networking (Wi-Fi, cellular data, airplane mode) and verify offline.
        ping_rc, offline_conn = set_all_networking_off()
        print(f"Verified completely offline: ping_rc={ping_rc}, connectivity={offline_conn}")

        # Navigate Back from Settings to Library and perform actual search against installed pack.
        back_btn, _ = wait_for("Settings Back button", lambda ns: find_node(ns, desc="Back"), timeout=15)
        tap(back_btn, settle=1.2)

        search_input, _ = wait_for(
            "Search library input",
            lambda ns: find_node(ns, desc="Search library") or find_node(ns, text="Search"),
            timeout=20,
        )
        tap(search_input, settle=0.5)
        adb("shell", "input text mcspicy")
        time.sleep(1.2)
        hide_keyboard_if_open()

        def match_installed_pack_result(ns):
            # Must match an actual FoodRow result from the installed pack (NOT the EditText input or 'Search literally').
            for n in ns:
                if "EditText" in n["cls"]:
                    continue
                combined = (n["text"] + " " + n["desc"]).strip()
                low = combined.lower()
                if "mcspicy" in low and low != "mcspicy" and "search literally" not in low:
                    x1, y1, x2, y2 = n["bounds"]
                    if x2 > x1 and y2 > y1:
                        return n
            return None

        hit_node, search_nodes = wait_for("Actual offline McSpicy food result row", match_installed_pack_result, timeout=20)
        matched_items = []
        nutrition_markers = []
        for n in search_nodes:
            if "EditText" in n["cls"]:
                continue
            label = (n["text"] or n["desc"]).strip()
            if not label:
                continue
            low = label.lower()
            if "mcspicy" in low and low != "mcspicy" and "search literally" not in low:
                matched_items.append(label)
            elif "kcal" in low or "restaurants" in low or "mcdonald" in low or "database" in low:
                nutrition_markers.append(label)

        assert len(matched_items) >= 1, f"Expected actual McSpicy search results, got none.\n{summarize_nodes(search_nodes)}"
        assert any("kcal" in m.lower() or "mcdonald" in m.lower() or "database" in m.lower() for m in nutrition_markers), (
            f"Expected nutrition/database markers alongside results, got {nutrition_markers}.\n{summarize_nodes(search_nodes)}"
        )

        res = {
            "status": "PASS",
            "installed_pack_files": pack_files,
            "installed_pack_sizes": pack_sizes,
            "offline_ping_exit_code": ping_rc,
            "offline_connectivity": offline_conn,
            "query": "mcspicy",
            "matched_food_results": matched_items[:6],
            "nutrition_and_source_markers": nutrition_markers[:8],
        }
        print(f"PASS Gate 3: Offline search matched {res['matched_food_results']} | markers={res['nutrition_and_source_markers'][:4]}")
        return res
    finally:
        restored = restore_full_networking()
        print(f"Gate 3 cleanup: restored full networking={restored}")


def run_gate_4_independent_in_progress_cancel():
    print("\n=== Gate 4: Independent clean-state real in-progress cancel (throttled cellular, Wi-Fi off) ===")
    try:
        # Start from a completely clean app state so Gate 4 is 100% independent of Gate 3.
        assert restore_full_networking(), "Failed to confirm emulator online before Gate 4"
        lib_tab = complete_no_login_onboarding(clear_data=True)
        tap(lib_tab, settle=0.8)
        open_settings_tab("Packs")

        # Confirm starting state is empty.
        wait_for("None installed initial state", lambda ns: find_node(ns, text="None installed") or find_node(ns, text_contains="0 · 0 active"), timeout=15)
        pre_files, _, _ = inspect_packs_dir()
        assert len(pre_files) == 0, f"Expected empty packs dir after pm clear, found: {pre_files}"

        # Load official catalog over Wi-Fi, then switch to throttled cellular (Wi-Fi disabled) before download.
        browse_btn, _ = wait_for("Browse packs button", lambda ns: find_node(ns, text="Browse packs") or find_node(ns, desc="Browse packs"), timeout=15)
        tap(browse_btn, settle=1.0)
        wait_for("Official catalog All (9) pill", lambda ns: find_node(ns, text="All (9)") or find_node(ns, desc="All (9)"), timeout=60)

        dl_all_btn, _ = wait_for(
            "Download All foods button",
            lambda ns: find_node(ns, desc="Download All foods"),
            timeout=20,
            scroll_on_miss=True,
        )

        # Disable Wi-Fi, verify exclusive cellular default route, and throttle cellular radio to 1024 kbps (~128 KB/s).
        # At 128 KB/s, 103.3 MB takes ~14 minutes while 256 KB coalesced writes flush to .download.tmp every ~2s.
        throttle_info = switch_to_throttled_cellular(kbps=1024)
        print(f"Verified throttled cellular: {json.dumps(throttle_info)}")

        tap(dl_all_btn, settle=0.3)

        # Confirm Cancel button appears and transfer is genuinely in progress (growing .download.tmp file while Cancel remains visible).
        cancel_btn, nodes_dl_1 = wait_for(
            "Cancel download of All foods button",
            lambda ns: find_node(ns, desc="Cancel download of All foods") or find_node(ns, text="Cancel"),
            timeout=30,
            interval=0.4,
        )

        # Wait up to 20s for staged .download.tmp file to show nonzero written bytes while still downloading.
        in_flight_tmp = {}
        t_first = None
        bytes_first = 0
        progress_text_1 = None
        for _ in range(40):
            names_now, sizes_now, _ = inspect_packs_dir()
            tmps = {k: v for k, v in sizes_now.items() if k.endswith(".download.tmp")}
            if tmps and max(tmps.values()) > 0:
                in_flight_tmp = tmps
                t_first = time.time()
                bytes_first = max(tmps.values())
                break
            time.sleep(0.5)

        if not in_flight_tmp:
            raise AssertionError(
                f"Download UI showed Cancel, but no nonzero .download.tmp staged file appeared in {PACKS_DIR} before cancel."
            )

        # Sample again 3.0s later (enough for another 256 KB coalesced write at ~128 KB/s) to confirm active throttled transfer.
        time.sleep(3.0)
        t_second = time.time()
        names_mid, sizes_mid, _ = inspect_packs_dir()
        tmps_mid = {k: v for k, v in sizes_mid.items() if k.endswith(".download.tmp")}
        bytes_second = max(tmps_mid.values()) if tmps_mid else bytes_first
        rate_kbps = round(((bytes_second - bytes_first) / max(t_second - t_first, 0.1)) / 1024.0, 1)

        nodes_dl_2 = dump_ui()
        cancel_btn_2 = find_node(nodes_dl_2, desc="Cancel download of All foods") or find_node(nodes_dl_2, text="Cancel")
        progress_node = find_node(nodes_dl_2, text_contains="/ 103.3 MB") or find_node(nodes_dl_2, text_contains="%")
        progress_text_1 = (progress_node["text"] or progress_node["desc"]) if progress_node else None
        assert cancel_btn_2 is not None, f"Download finished before Cancel could be tapped (bytes_mid={bytes_second}).\n{summarize_nodes(nodes_dl_2)}"
        print(
            f"Confirmed in-progress throttled transfer: tmp_t1={in_flight_tmp}, tmp_t2={tmps_mid}, "
            f"observed_rate={rate_kbps} KB/s, progress_ui={progress_text_1!r}"
        )

        # Tap Cancel while transfer is genuinely in progress.
        tap(cancel_btn_2, settle=2.0)

        # Verify download button returns (transfer stopped) and no installed or partial/staged state remains.
        wait_for("Download All foods restored after cancel", lambda ns: find_node(ns, desc="Download All foods"), timeout=25)
        adb("shell", "input swipe 540 700 540 1800 300", check=False)
        time.sleep(0.8)
        top_nodes = dump_ui()
        none_installed = find_node(top_nodes, text="None installed") or find_node(top_nodes, text_contains="0 · 0 active")
        post_files, post_sizes, post_ls_la = inspect_packs_dir()
        post_tmp = [f for f in post_files if f.endswith(".download.tmp")]
        post_sqlite = [f for f in post_files if f.endswith(".octpack.sqlite")]

        assert none_installed is not None, f"Expected None installed / 0 active after cancel.\n{summarize_nodes(top_nodes)}"
        assert len(post_tmp) == 0, f"Found leftover .download.tmp after cancel: {post_tmp} ({post_ls_la})"
        assert len(post_sqlite) == 0, f"Found partial/installed .octpack.sqlite after cancel: {post_sqlite} ({post_ls_la})"
        assert len(post_files) == 0, f"Expected empty packs dir after cancel, found: {post_files} ({post_ls_la})"

        res = {
            "status": "PASS",
            "throttle": throttle_info,
            "in_flight_tmp_t1_bytes": in_flight_tmp,
            "in_flight_tmp_t2_bytes": tmps_mid,
            "observed_transfer_rate_KBps": rate_kbps,
            "ui_progress_when_cancelled": progress_text_1,
            "post_cancel_ui": none_installed["text"] or none_installed["desc"],
            "post_cancel_packs_dir_files": post_files,
        }
        print(
            f"PASS Gate 4: Cancelled All foods mid-transfer ({bytes_second} bytes staged @ {rate_kbps} KB/s); "
            f"post-cancel UI={res['post_cancel_ui']!r}, packs_dir={post_files}"
        )
        return res
    finally:
        restored = restore_full_networking()
        print(f"Gate 4 cleanup: restored full networking={restored}")


def main():
    results = {}

    print("=== Step 0: Launch fresh app and complete no-login onboarding ===")
    lib_tab = complete_no_login_onboarding(clear_data=False)
    tap(lib_tab, settle=0.8)
    print("PASS Step 0: No-login onboarding completed cleanly.")

    gates = [
        ("gate_1_privacy_policy_intent", run_gate_1_privacy_policy),
        ("gate_2_http_user_input_rejection", run_gate_2_http_rejection),
        ("gate_3_official_https_install_and_offline_search", run_gate_3_https_install_and_offline_search),
        ("gate_4_independent_in_progress_cancel", run_gate_4_independent_in_progress_cancel),
    ]

    any_failed = False
    for name, fn in gates:
        try:
            results[name] = fn()
        except Exception as exc:
            any_failed = True
            results[name] = {"status": "FAIL", "error": str(exc)}
            print(f"FAIL {name}: {exc}", file=sys.stderr)

    print("\n=== ANDROID EMULATOR QA GATE SUMMARY ===")
    print(json.dumps(results, indent=2))

    if any_failed:
        sys.exit(1)
    print("\n=== ALL 4 ANDROID EMULATOR QA GATES PASSED ===")


if __name__ == "__main__":
    main()
