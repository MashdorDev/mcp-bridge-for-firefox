"""Starting Firefox when no browser is connected (#97): browsers_open and --launch-firefox"""

import asyncio
from unittest.mock import Mock

import pytest

import test_imports  # Automatic path setup
import server.launch as launch
import server.server as server_module
from fastmcp.exceptions import ToolError
from server.mcp_tools import FoxMCPTools
from server.server import FoxMCPServer, launch_setting


def connect(server, instance_id="ff01-id", name=None):
    socket = Mock()
    server._add_browser(socket)
    server._handle_hello(socket, {"instance_id": instance_id, **({"name": name} if name else {})})
    return socket


def fake_firefox(monkeypatch, server, starts, answers=True):
    """start_firefox that records its profile and, if answers, has an add-on say hello"""
    loop = asyncio.get_running_loop()

    def start(profile=None):
        starts.append(profile)
        if answers:
            loop.call_soon_threadsafe(connect, server, f"ff0{len(starts)}-id")
        return "firefox.exe"

    monkeypatch.setattr(server_module, "start_firefox", start)
    monkeypatch.setattr(server_module, "firefox_running", lambda: False)


def test_firefox_from_the_environment(tmp_path, monkeypatch):
    program = tmp_path / "firefox.exe"
    program.write_text("")
    monkeypatch.setenv("FOXMCP_FIREFOX", str(program))
    assert launch.find_firefox() == str(program)
    monkeypatch.setenv("FOXMCP_FIREFOX", str(tmp_path / "missing.exe"))
    assert launch.find_firefox() is None


def test_a_profile_is_passed_by_name():
    assert launch.firefox_command("firefox", "Lost Tribe") == ["firefox", "-P", "Lost Tribe"]
    assert launch.firefox_command("firefox", None) == ["firefox"]


def test_launch_setting():
    assert launch_setting("") is None and launch_setting("0") is None
    assert launch_setting("1") == "" and launch_setting("true") == ""
    assert launch_setting("Lost Tribe") == "Lost Tribe"


@pytest.mark.asyncio
async def test_open_browser_acts_on_the_browser_that_connects(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    connect(server, "old0-id", name="Work")
    starts = []
    fake_firefox(monkeypatch, server, starts)
    program, browser = await server.open_browser("Lost Tribe", wait_s=2)
    assert starts == ["Lost Tribe"] and program == "firefox.exe"
    assert browser.key == "ff01-id" and server.active_browser == "ff01-id"


@pytest.mark.asyncio
async def test_open_browser_gives_up_when_no_add_on_connects(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    fake_firefox(monkeypatch, server, [], answers=False)
    assert (await server.open_browser(wait_s=0.3))[1] is None


@pytest.mark.asyncio
async def test_a_request_with_no_browser_starts_firefox_when_set(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765, launch_firefox="")
    starts = []
    fake_firefox(monkeypatch, server, starts)

    async def send(message):
        server.pending_requests[message["id"]].set_result({"type": "response", "data": {"tabs": []}})
        return True

    server.send_to_extension = send
    response = await server.send_request_and_wait({"id": "r1", "type": "request", "action": "tabs.list"})
    assert starts == [None] and response["data"] == {"tabs": []}


@pytest.mark.asyncio
async def test_a_failed_start_is_not_retried_on_every_request(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765, launch_firefox="Agent")
    monkeypatch.setattr(server_module, "BROWSER_OPEN_WAIT_S", 0.2)
    starts = []
    fake_firefox(monkeypatch, server, starts, answers=False)
    first = await server.send_request_and_wait({"id": "r1", "type": "request", "action": "tabs.list"})
    second = await server.send_request_and_wait({"id": "r2", "type": "request", "action": "tabs.list"})
    assert starts == ["Agent"]
    assert "no add-on connected" in first["error"] and "no add-on connected" in second["error"]


@pytest.mark.asyncio
async def test_without_the_setting_nothing_starts(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    starts = []
    fake_firefox(monkeypatch, server, starts)
    response = await server.send_request_and_wait({"id": "r1", "type": "request", "action": "tabs.list"})
    assert starts == [] and "error" in response


async def open_tool(server, **kwargs):
    tool = await FoxMCPTools(server).mcp.get_tool("browsers_open")
    try:
        return await tool.fn(**kwargs)
    except ToolError as error:
        return "ERROR " + str(error)


@pytest.mark.asyncio
async def test_the_tool_starts_firefox_and_says_which_browser(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    fake_firefox(monkeypatch, server, [])
    assert (await open_tool(server)).startswith("Started Firefox: Firefox ff01")


@pytest.mark.asyncio
async def test_the_tool_needs_a_profile_when_a_browser_is_connected(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    connect(server, "old0-id", name="Work")
    starts = []
    fake_firefox(monkeypatch, server, starts)
    assert "already connected" in await open_tool(server)
    assert starts == []
    assert (await open_tool(server, profile="Lost Tribe")).startswith("Started Firefox")
    assert starts == ["Lost Tribe"]


@pytest.mark.asyncio
async def test_the_tool_reports_a_firefox_that_will_not_start(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)

    def start(profile=None):
        raise FileNotFoundError("Found no Firefox to start")

    monkeypatch.setattr(server_module, "start_firefox", start)
    monkeypatch.setattr(server_module, "firefox_running", lambda: False)
    assert "Could not start Firefox: Found no Firefox" in await open_tool(server)


@pytest.mark.asyncio
async def test_a_running_firefox_reconnecting_is_not_taken_for_the_started_one(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    server.listening_since = server_module.time.monotonic()
    starts = []
    fake_firefox(monkeypatch, server, starts)
    monkeypatch.setattr(server_module, "firefox_running", lambda: True)
    asyncio.get_running_loop().call_later(0.2, connect, server, "e948-id", "Everyday")
    result = await open_tool(server, profile="Lost Tribe")
    assert starts == ["Lost Tribe"] and "Firefox ff01" in result


@pytest.mark.asyncio
async def test_no_start_while_another_firefox_is_connected(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765, launch_firefox="")
    connect(server, "work-id", name="Work")
    tribe = connect(server, "trib-id", name="Lost Tribe")
    server.select_browser("Lost Tribe")
    server._remove_browser(tribe)
    server.firefox_gone.clear()
    starts = []
    fake_firefox(monkeypatch, server, starts)
    response = await server.send_request_and_wait({"id": "r1", "type": "request", "action": "tabs.list"})
    assert starts == [] and "Work" in response["error"]
    assert "already connected (Work)" in await open_tool(server)


@pytest.mark.asyncio
async def test_a_firefox_that_just_dropped_gets_time_to_come_back(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    socket = connect(server, "ever-id", name="Everyday")
    server._remove_browser(socket)
    starts = []
    fake_firefox(monkeypatch, server, starts)
    monkeypatch.setattr(server_module, "firefox_running", lambda: True)
    asyncio.get_running_loop().call_later(0.2, connect, server, "ever-id", "Everyday")
    assert "already connected (Everyday)" in await open_tool(server)
    assert starts == []


@pytest.mark.asyncio
async def test_thunderbird_is_not_taken_for_the_started_firefox(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    starts = []
    fake_firefox(monkeypatch, server, starts)
    loop = asyncio.get_running_loop()

    def thunderbird():
        socket = Mock()
        server._add_browser(socket)
        server._handle_hello(socket, {"instance_id": "tb00-id", "app": "thunderbird"})

    loop.call_soon(thunderbird)
    _, browser = await server.open_browser("Agent", wait_s=2)
    assert browser.app == "firefox" and server.active_browser == browser.key


@pytest.mark.asyncio
async def test_only_thunderbird_connected_still_starts_firefox(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    socket = Mock()
    server._add_browser(socket)
    server._handle_hello(socket, {"instance_id": "tb00-id", "app": "thunderbird"})
    fake_firefox(monkeypatch, server, [])
    assert (await open_tool(server)).startswith("Started Firefox")


@pytest.mark.asyncio
async def test_a_connected_profile_is_selected_not_started(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    connect(server, "work-id", name="Work")
    connect(server, "trib-id", name="Lost Tribe")
    server.select_browser("Work")
    starts = []
    fake_firefox(monkeypatch, server, starts)
    assert "already connected, and tools now act on it" in await open_tool(server, profile="lost tribe")
    assert starts == [] and server.active_browser == "trib-id"


@pytest.mark.asyncio
async def test_the_tool_and_auto_start_share_one_firefox(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765, launch_firefox="")
    starts = []
    fake_firefox(monkeypatch, server, starts)

    async def send(message):
        server.pending_requests[message["id"]].set_result({"type": "response", "data": {}})
        return True

    server.send_to_extension = send
    await asyncio.gather(open_tool(server),
                         server.send_request_and_wait({"id": "r1", "type": "request", "action": "tabs.list"}))
    assert starts == [None]


@pytest.mark.asyncio
async def test_no_start_after_the_chosen_browser_drops(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765, launch_firefox="")
    socket = connect(server, "agen-id", name="Agent")
    server._remove_browser(socket)
    starts = []
    fake_firefox(monkeypatch, server, starts)
    response = await server.send_request_and_wait({"id": "r1", "type": "request", "action": "content.type",
                                                    "data": {"tabId": 7}})
    assert starts == [] and "is disconnected" in response["error"]


@pytest.mark.asyncio
async def test_a_profile_that_connects_during_the_wait_is_not_started_again(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    server.listening_since = server_module.time.monotonic()
    starts = []
    fake_firefox(monkeypatch, server, starts)
    monkeypatch.setattr(server_module, "firefox_running", lambda: True)
    asyncio.get_running_loop().call_later(0.2, connect, server, "agen-id", "Agent")
    assert "already connected" in await open_tool(server, profile="Agent")
    assert starts == []


@pytest.mark.asyncio
async def test_a_profile_reconnecting_during_the_wait_is_not_the_started_one(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    everyday = connect(server, "ever-id", name="Everyday")
    fake_firefox(monkeypatch, server, [], answers=False)
    loop = asyncio.get_running_loop()
    loop.call_later(0.1, server._remove_browser, everyday)
    loop.call_later(0.2, connect, server, "ever-id", "Everyday")
    assert (await server.open_browser("Agen", wait_s=0.5))[1] is None


@pytest.mark.asyncio
async def test_a_profile_that_just_dropped_while_firefox_runs_is_not_the_started_one(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    server._remove_browser(connect(server, "ever-id", name="Everyday"))
    fake_firefox(monkeypatch, server, [], answers=False)
    monkeypatch.setattr(server_module, "firefox_running", lambda: True)
    asyncio.get_running_loop().call_later(0.1, connect, server, "ever-id", "Everyday")
    assert (await server.open_browser("Agen", wait_s=0.5))[1] is None


@pytest.mark.asyncio
async def test_reopening_a_profile_that_just_closed_is_found(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765)
    server._remove_browser(connect(server, "ever-id", name="Everyday"))
    fake_firefox(monkeypatch, server, [], answers=False)
    asyncio.get_running_loop().call_later(0.1, connect, server, "ever-id", "Everyday")
    _, browser = await server.open_browser(wait_s=1)
    assert browser is not None and browser.key == "ever-id"


@pytest.mark.asyncio
async def test_a_firefox_connecting_clears_an_earlier_failed_start(monkeypatch):
    server = FoxMCPServer(host="localhost", port=8765, launch_firefox="")
    monkeypatch.setattr(server_module, "BROWSER_OPEN_WAIT_S", 0.2)
    fake_firefox(monkeypatch, server, [], answers=False)
    await server.send_request_and_wait({"id": "r1", "type": "request", "action": "tabs.list"})
    assert server._launch_problem
    connect(server, "ever-id", name="Everyday")
    assert server._launch_problem == "" and server._launch_failed_at is None
