"""A content request that times out says what Firefox knows about the tab (#101),
and browsers_list says when profiles have no name to tell them apart by"""

from unittest.mock import Mock

import pytest

import test_imports  # Automatic path setup
import server.server as server_module
from server.mcp_tools import FoxMCPTools
from server.server import FoxMCPServer


def server_with_tabs(tabs):
    """A server whose browser never answers content requests and lists `tabs`"""
    server = FoxMCPServer(host="localhost", port=8765)
    server.extension_connection = Mock()
    server.sent = []

    async def send(message):
        server.sent.append(message)
        if message["action"] == "tabs.list" and tabs is not None:
            server.pending_requests[message["id"]].set_result({"type": "response", "data": {"tabs": tabs}})
        return True

    server.send_to_extension = send
    return server


async def read_text(server):
    request = {"id": "r1", "type": "request", "action": "content.get_text", "data": {"tabId": 34}}
    return (await server.send_request_and_wait(request, timeout=0.05))["error"]


@pytest.mark.asyncio
async def test_a_tab_that_never_loaded_says_so():
    tab = {"id": 34, "url": "https://discord.com/channels/@me", "title": "https://discord.com/channels/@me",
           "status": "loading"}
    error = await read_text(server_with_tabs([tab]))
    assert "Firefox is still loading it and has no title yet" in error
    assert "probably hung" not in error


@pytest.mark.asyncio
async def test_a_wait_poll_does_not_spend_time_asking():
    server = server_with_tabs([{"id": 34, "status": "loading"}])
    request = {"id": "r1", "type": "request", "action": "content.wait_check", "data": {"tabId": 34}}
    error = (await server.send_request_and_wait(request, timeout=0.05))["error"]
    assert "probably hung" in error and [m["action"] for m in server.sent] == ["content.wait_check"]


@pytest.mark.asyncio
async def test_a_loaded_tab_is_probably_hung():
    tab = {"id": 34, "url": "https://example.org/", "title": "Example", "status": "complete"}
    assert "so its page is probably hung" in await read_text(server_with_tabs([tab]))


@pytest.mark.asyncio
async def test_a_closed_tab_is_no_longer_open():
    assert "no longer open" in await read_text(server_with_tabs([]))


@pytest.mark.asyncio
async def test_no_tab_list_keeps_the_old_message(monkeypatch):
    monkeypatch.setattr(server_module, "UNANSWERED_TAB_CHECK_S", 0.05)
    assert "so its page is probably hung" in await read_text(server_with_tabs(None))


@pytest.mark.asyncio
async def test_the_tab_is_asked_about_in_the_browser_the_request_went_to():
    server = server_with_tabs([])
    request = {"id": "r1", "type": "request", "action": "content.get_text", "data": {"tabId": 34},
               "to_browser": "work"}
    await server.send_request_and_wait(request, timeout=0.05)
    assert server.sent[-1]["action"] == "tabs.list" and server.sent[-1]["to_browser"] == "work"


@pytest.mark.asyncio
async def test_the_tab_is_asked_about_where_it_went_even_if_another_browser_is_active_now():
    server = server_with_tabs([])
    first = server.active_browser
    sending = server.send_to_extension

    async def send(message):
        if message["action"] == "content.get_text":
            server.active_browser = "another"
        return await sending(message)

    server.send_to_extension = send
    await read_text(server)
    assert server.sent[-1]["to_browser"] == first


async def listed(names):
    server = FoxMCPServer(host="localhost", port=8765)
    for i, name in enumerate(names):
        socket = Mock()
        server._add_browser(socket)
        server._handle_hello(socket, {"instance_id": f"{i}abc-id", **({"name": name} if name else {})})
    tool = await FoxMCPTools(server).mcp.get_tool("browsers_list")
    return await tool.fn()


@pytest.mark.asyncio
async def test_unnamed_profiles_are_pointed_out():
    listing = await listed(["Lost Tribe", None])
    assert "Firefox 1abc: no name set" in listing


@pytest.mark.asyncio
async def test_named_profiles_need_no_note():
    assert "no name set" not in await listed(["Lost Tribe", "Work"])
    assert "no name set" not in await listed([None])
