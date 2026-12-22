"""Which process a --stdio server watches on Windows, past the launchers (FOXMCP-9)"""

import os

import pytest

import test_imports  # Automatic path setup
from server.server import client_pid, is_venv_python

BASE_PYTHON = r"C:\Python314\python.exe"


@pytest.fixture
def venv_python(tmp_path):
    (tmp_path / "venv" / "Scripts").mkdir(parents=True)
    (tmp_path / "venv" / "pyvenv.cfg").write_text("home = C:\\Python314\n")
    return str(tmp_path / "venv" / "Scripts" / "python.exe")


def watched(monkeypatch, processes, paths):
    monkeypatch.setattr(os, "getppid", lambda: 30)
    return client_pid(processes, program_path=paths.get)


def test_the_venv_redirector_is_skipped_for_the_client(monkeypatch, venv_python):
    processes = {30: (20, "python.exe"), 20: (10, "claude.exe")}
    assert watched(monkeypatch, processes, {30: venv_python}) == 20


def test_uvx_and_its_trampoline_are_skipped(monkeypatch, venv_python):
    processes = {30: (25, "python.exe"), 25: (22, "mcp-bridge-for-firefox.exe"),
                 22: (20, "uvx.exe"), 20: (10, "claude.exe")}
    assert watched(monkeypatch, processes, {30: venv_python}) == 20


def test_a_client_written_in_python_is_watched_itself(monkeypatch, venv_python):
    # The server's own venv redirector, then a base Python that is the client
    processes = {30: (20, "python.exe"), 20: (10, "python.exe"), 10: (1, "explorer.exe")}
    assert watched(monkeypatch, processes, {30: venv_python, 20: BASE_PYTHON}) == 20


def test_a_shim_in_front_of_uvx_is_skipped_too(monkeypatch, venv_python):
    processes = {30: (25, "python.exe"), 25: (23, "mcp-bridge-for-firefox.exe"), 23: (22, "uv.exe"),
                 22: (21, "uvx.exe"), 21: (20, "uvx.exe"), 20: (10, "claude.exe")}
    assert watched(monkeypatch, processes, {30: venv_python}) == 20


def test_a_parent_that_is_not_a_launcher_is_watched(monkeypatch):
    assert watched(monkeypatch, {30: (20, "claude.exe")}, {}) == 30


def test_a_process_gone_from_the_table_ends_the_walk(monkeypatch):
    assert watched(monkeypatch, {30: (20, "uvx.exe")}, {}) == 20


def test_venv_python_needs_pyvenv_cfg(tmp_path):
    scripts = tmp_path / "venv" / "Scripts"
    scripts.mkdir(parents=True)
    (tmp_path / "venv" / "pyvenv.cfg").write_text("home = C:\\Python314\n")
    assert is_venv_python(str(scripts / "python.exe"))
    assert not is_venv_python(str(tmp_path / "python.exe"))
    assert not is_venv_python(None)
