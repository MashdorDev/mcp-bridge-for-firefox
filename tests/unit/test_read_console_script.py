"""Tests for the bundled read-console.py predefined script"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

import test_imports  # Automatic path setup
from server.mcp_tools import predefined_script_command

SCRIPT = Path(__file__).resolve().parents[2] / "predefined-ex" / "read-console.py"


def run(*arguments):
    return subprocess.run([sys.executable, str(SCRIPT), *arguments],
                          capture_output=True, text=True, timeout=30)


def embedded_arguments(output):
    """The argument list the script put into the JavaScript it printed"""
    line = next(line for line in output.splitlines() if "] = [" in line)
    return json.loads(line.split("] = ", 1)[1].rstrip(";"))


def test_without_arguments_it_reads_the_last_50_entries_of_any_level():
    result = run()

    assert result.returncode == 0, result.stderr
    assert result.stdout.startswith("(() => {")
    assert embedded_arguments(result.stdout) == [None, None, 50, False]


def test_arguments_reach_the_generated_script():
    result = run("--level", "error", "--pattern", 'say "hi"', "--limit", "7", "--clear")

    assert result.returncode == 0, result.stderr
    assert embedded_arguments(result.stdout) == ["error", 'say "hi"', 7, True]


@pytest.mark.parametrize("arguments", [
    ["--limit", "0"], ["--limit", "501"], ["--limit", "many"], ["--level", "trace"],
    ["--unknown"],
])
def test_bad_arguments_exit_with_a_usage_message(arguments):
    result = run(*arguments)

    assert result.returncode != 0
    assert "read-console.py" in result.stderr
    assert result.stdout == ""


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_generated_javascript_is_valid(tmp_path):
    generated = tmp_path / "generated.js"
    generated.write_text(run("--level", "error", "--pattern", "it's \"x\"").stdout, encoding="utf-8")

    check = subprocess.run(["node", "--check", str(generated)], capture_output=True, text=True)

    assert check.returncode == 0, check.stderr


def test_a_python_script_runs_with_the_servers_python_on_windows(monkeypatch):
    # A .py file is not a program Windows can start, shebang or not
    monkeypatch.setattr(sys, "platform", "win32")
    assert predefined_script_command(str(SCRIPT)) == [sys.executable, str(SCRIPT)]
    assert predefined_script_command("/scripts/dom-summarize.sh") == ["/scripts/dom-summarize.sh"]


def test_elsewhere_its_shebang_picks_the_python(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    assert predefined_script_command("/scripts/scrape.py") == ["/scripts/scrape.py"]
