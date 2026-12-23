"""
Tests for the popup's what's-new note (extension/whatsnew.js)

The version arithmetic behind the note. Get it wrong and people see a stale
note forever or never see one, and neither shows up in a manual click-through.
Runs the module in Node.
"""

import json
import os
import re
import shutil
import subprocess

import pytest

WHATSNEW_JS = os.path.join(os.path.dirname(__file__), "..", "..", "extension", "whatsnew.js")

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="needs Node")

FIXTURES = [
    {"version": "2.0.0", "highlights": ["two"]},
    {"version": "1.2.0", "highlights": ["one-two"]},
    {"version": "1.1.0", "highlights": ["one-one"]},
]


def run(expression):
    script = (
        f"const w = require({json.dumps(os.path.abspath(WHATSNEW_JS))});"
        f"const FIXTURES = {json.dumps(FIXTURES)};"
        f"console.log(JSON.stringify({expression}))"
    )
    out = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def versions(last_seen, current):
    return [e["version"] for e in run(f"w.highlightsSince({json.dumps(last_seen)}, {json.dumps(current)}, FIXTURES)")]


def test_versions_compare_as_numbers_not_strings():
    assert run("[w.compareVersions('1.0.10', '1.0.9'), w.compareVersions('1.0.9', '1.0.10'), w.compareVersions('1.0', '1.0.0')]") == [1, -1, 0]


def test_fresh_install_is_shown_nothing():
    assert versions(None, "2.0.0") == []


def test_nothing_is_shown_once_the_running_version_was_seen():
    assert versions("2.0.0", "2.0.0") == []


def test_a_skipped_release_is_not_lost():
    assert versions("1.0.0", "2.0.0") == ["2.0.0", "1.2.0", "1.1.0"]


def test_an_entry_ahead_of_the_running_version_is_not_shown_yet():
    assert versions("1.1.0", "1.2.0") == ["1.2.0"]


def test_a_downgrade_shows_nothing():
    assert versions("2.0.0", "1.2.0") == []


@pytest.mark.parametrize("details,last_seen,expected", [
    ({"reason": "install"}, None, "1.2.0"),
    ({"reason": "update", "previousVersion": "1.1.0"}, None, "1.1.0"),
    # A second update before the popup was opened keeps the older mark
    ({"reason": "update", "previousVersion": "1.1.5"}, "1.1.0", None),
    ({"reason": "update", "previousVersion": "1.2.0"}, None, None),
    ({"reason": "update"}, None, None),
    ({"reason": "browser_update"}, None, None),
])
def test_version_remembered_on_install_and_update(details, last_seen, expected):
    assert run(f"w.versionToRemember({json.dumps(details)}, '1.2.0', {json.dumps(last_seen)})") == expected


def test_every_real_entry_has_a_version_and_a_highlight():
    for entry in run("w.WHATS_NEW_ENTRIES"):
        assert re.fullmatch(r"\d+\.\d+\.\d+", entry["version"])
        assert entry["highlights"] and all(entry["highlights"])
