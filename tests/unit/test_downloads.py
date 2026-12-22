"""
Tests for content_list_downloads and content_wait_for_download

The add-on answers downloads.check with one look at a download; the server
repeats it until the download ends. A stub plays a download that goes from
in progress to finished over a few looks.
"""

import pytest

import test_imports  # Automatic path setup
from server import mcp_tools
from server.mcp_tools import FoxMCPTools
from fastmcp.exceptions import ToolError

ITEM = {"id": 7, "filename": "C:\\Users\\a\\Downloads\\report.csv", "url": "https://example.com/export?id=1",
        "state": "in_progress", "bytes": 10, "totalBytes": 100, "error": None, "exists": True}


class StubWebSocketServer:
    def __init__(self, states):
        self.requests = []
        self.states = list(states)
        self.response = None

    async def send_request_and_wait(self, request, timeout=None):
        self.requests.append(request)
        if self.response is not None:
            return self.response
        if request["action"] == "downloads.list":
            return {"type": "response", "data": {"downloads": [dict(ITEM, state="complete")]}}
        state = self.states.pop(0) if len(self.states) > 1 else self.states[0]
        if isinstance(state, tuple):  # (newest, followed) as the add-on would answer
            return {"type": "response", "data": {"download": state[0], "followed": state[1]}}
        download = None if state is None else dict(ITEM, state=state, error="NETWORK_FAILED" if state == "interrupted" else None)
        followed = download if request["data"].get("followId") == ITEM["id"] else None
        return {"type": "response", "data": {"download": download, "followed": followed}}


@pytest.fixture(autouse=True)
def fast_poll(monkeypatch):
    monkeypatch.setattr(mcp_tools, "DOWNLOAD_POLL_S", 0.01)


def tool_caller(server):
    tools = FoxMCPTools(server)

    async def call(name, **kwargs):
        tool = await tools.mcp.get_tool(name)
        return await tool.fn(**kwargs)
    return call


@pytest.mark.asyncio
async def test_waits_until_the_download_completes():
    server = StubWebSocketServer([None, "in_progress", "in_progress", "complete"])
    result = await tool_caller(server)("content_wait_for_download", url_contains="export", timeout=5)
    assert result.startswith("Saved to C:\\Users\\a\\Downloads\\report.csv")
    assert len(server.requests) == 4
    # The look-back starts at started_within (10 s) and grows with the wait,
    # so an export from 30 s earlier is outside it
    assert all(r["data"]["urlContains"] == "export" for r in server.requests)
    assert 10000 <= server.requests[0]["data"]["sinceMs"] < 11000
    assert server.requests[-1]["data"]["sinceMs"] >= server.requests[0]["data"]["sinceMs"]


@pytest.mark.asyncio
async def test_a_newer_download_takes_over_from_an_older_one():
    # An unrelated download was going when the wait began; the export starts later
    older = dict(ITEM, startTime="2026-12-21T10:00:00.000Z")
    export = dict(ITEM, id=8, state="in_progress", startTime="2026-12-21T10:00:05.000Z")
    server = StubWebSocketServer([(older, None), (export, older), (dict(export, state="complete"), dict(export, state="complete"))])
    result = await tool_caller(server)("content_wait_for_download", timeout=5)
    assert "- [8] complete" in result
    assert server.requests[1]["data"]["followId"] == 7


@pytest.mark.asyncio
async def test_a_found_download_that_leaves_the_window_is_still_followed():
    # The window answer goes empty, but the download is still there by id
    server = StubWebSocketServer([(dict(ITEM), None), (None, dict(ITEM)), (None, dict(ITEM, state="complete"))])
    result = await tool_caller(server)("content_wait_for_download", timeout=5)
    assert result.startswith("Saved to")


@pytest.mark.asyncio
async def test_a_second_wait_skips_the_download_the_first_returned():
    server = StubWebSocketServer(["complete"])
    call = tool_caller(server)
    assert (await call("content_wait_for_download", timeout=5)).startswith("Saved to")
    server.states = [None]
    result = await call("content_wait_for_download", timeout=0.05)
    assert result.startswith("Timed out")
    assert server.requests[-1]["data"]["skipKeys"] == ["7@None"]


@pytest.mark.asyncio
async def test_a_download_that_already_finished_counts():
    server = StubWebSocketServer(["complete"])
    result = await tool_caller(server)("content_wait_for_download", timeout=5)
    assert result.startswith("Saved to") and len(server.requests) == 1


@pytest.mark.asyncio
async def test_a_paused_download_is_still_waited_for():
    paused = dict(ITEM, state="interrupted", paused=True, error=None)
    server = StubWebSocketServer([(paused, None), (paused, paused), (None, dict(ITEM, state="complete"))])
    result = await tool_caller(server)("content_wait_for_download", timeout=5)
    assert result.startswith("Saved to") and len(server.requests) == 3


@pytest.mark.asyncio
async def test_a_download_cleared_while_waiting_ends_the_wait():
    server = StubWebSocketServer(["in_progress", (None, None)])
    with pytest.raises(ToolError, match="download 7 is no longer in Firefox's list"):
        await tool_caller(server)("content_wait_for_download", timeout=5)


@pytest.mark.asyncio
async def test_an_interrupted_download_says_why():
    server = StubWebSocketServer(["interrupted"])
    result = await tool_caller(server)("content_wait_for_download", download_id=7)
    assert "stopped (NETWORK_FAILED)" in result
    assert server.requests[0]["data"] == {"downloadId": 7}


@pytest.mark.asyncio
async def test_times_out_naming_what_it_waited_for():
    server = StubWebSocketServer([None])
    result = await tool_caller(server)("content_wait_for_download", url_contains="export", timeout=0.05)
    assert result.startswith('Timed out after 0.05 s: no download whose URL has "export" started')


@pytest.mark.asyncio
async def test_times_out_with_a_download_still_going():
    server = StubWebSocketServer(["in_progress"])
    result = await tool_caller(server)("content_wait_for_download", timeout=0.05)
    assert result.startswith("Timed out after 0.05 s with the download still going")


@pytest.mark.asyncio
async def test_a_turned_off_permission_ends_the_wait_at_once():
    server = StubWebSocketServer([None])
    server.response = {"error": '"See downloads and where they were saved" is turned off in this browser\'s MCP Bridge settings.'}
    # A "Failed ..." result reaches the client as a tool error
    with pytest.raises(ToolError, match="Failed to wait for a download"):
        await tool_caller(server)("content_wait_for_download", timeout=5)
    assert len(server.requests) == 1


@pytest.mark.asyncio
async def test_id_and_url_together_are_refused():
    with pytest.raises((ValueError, ToolError)):
        await tool_caller(StubWebSocketServer([None]))("content_wait_for_download", download_id=7, url_contains="x")


@pytest.mark.asyncio
async def test_list_clamps_the_limit_and_shows_paths():
    server = StubWebSocketServer([None])
    result = await tool_caller(server)("content_list_downloads", limit=500)
    assert server.requests[0]["data"] == {"limit": 100}
    assert result == "- [7] complete: C:\\Users\\a\\Downloads\\report.csv (100 bytes) from https://example.com/export?id=1"
