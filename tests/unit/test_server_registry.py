"""
The registry of running servers (FOXMCP-4): a server started without --port
lists {pid, port, started} in a folder, the native host gives the add-on the
live ones, and a server whose ports are all taken moves to any free port
instead of failing
"""

import asyncio
import json
import os
import sys
import socket

import pytest

import test_imports  # Automatic path setup
from server.native_host import answer, live_servers, register_server
import server.server as server_module
from server.server import EXTRA_SERVER_PORTS, FoxMCPServer


def test_a_registered_server_is_listed(tmp_path):
    path = register_server(9123, str(tmp_path), pid=os.getpid())

    assert os.path.basename(path) == f'{os.getpid()}.json'
    entry = json.load(open(path))
    assert entry['port'] == 9123 and entry['pid'] == os.getpid() and entry['started'] > 0
    assert [s['port'] for s in live_servers(str(tmp_path))] == [9123]


def test_a_dead_server_is_dropped_and_a_server_removes_its_file(tmp_path):
    live = register_server(9001, str(tmp_path), pid=111)
    dead = register_server(9002, str(tmp_path), pid=222)
    (tmp_path / 'junk.json').write_text('not json')

    servers = live_servers(str(tmp_path), is_running=lambda pid: pid == 111)

    assert [(s['pid'], s['port']) for s in servers] == [(111, 9001)]
    assert os.path.exists(dead), "the native host only reads"
    live_servers(str(tmp_path), is_running=lambda pid: pid == 111, prune=True)
    assert os.path.exists(live) and not os.path.exists(dead)


def test_no_registry_folder_means_no_servers(tmp_path):
    assert live_servers(str(tmp_path / 'missing')) == []


def test_the_native_host_answers_the_server_list(tmp_path):
    register_server(9555, str(tmp_path / 'servers'))

    reply = answer({'get': 'servers'}, str(tmp_path / 'token'), str(tmp_path / 'servers'))

    assert [s['port'] for s in reply['servers']] == [9555]
    assert answer({'get': 'other'}, str(tmp_path / 'token'), str(tmp_path / 'servers')) == {'error': 'unknown request'}


def free_run(count: int) -> int:
    """The first of `count` consecutive ports free right now"""
    for _ in range(50):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            first = sock.getsockname()[1]
        if first + count < 65536 and all(_free(p) for p in range(first, first + count)):
            return first
    raise RuntimeError('no run of free ports')


def _free(port: int) -> bool:
    with socket.socket() as sock:
        try:
            sock.bind(('127.0.0.1', port))
            return True
        except OSError:
            return False


async def started(server: FoxMCPServer) -> asyncio.Task:
    task = asyncio.create_task(server.start_server())
    for _ in range(200):
        if server.listening_since is not None or task.done():
            break
        await asyncio.sleep(0.02)
    return task


@pytest.mark.asyncio
async def test_a_listed_server_takes_any_port_when_the_fixed_ones_are_taken(tmp_path):
    first = free_run(EXTRA_SERVER_PORTS + 1)
    holders = []
    for port in range(first, first + EXTRA_SERVER_PORTS + 1):
        holder = socket.socket()
        holder.bind(('127.0.0.1', port))
        holder.listen(1)
        holders.append(holder)
    server = FoxMCPServer(port=first, start_mcp=False, servers_dir=str(tmp_path))
    try:
        task = await started(server)
        assert not task.done(), task.exception()

        assert server.port not in range(first, first + EXTRA_SERVER_PORTS + 1)
        assert [s['port'] for s in live_servers(str(tmp_path))] == [server.port]
        reason = server.no_browser_reason()
        assert f'port {server.port}' in reason and f'Ports {first} to {first + EXTRA_SERVER_PORTS} were taken' in reason

        await server.shutdown(task)
        assert live_servers(str(tmp_path)) == []
    finally:
        for holder in holders:
            holder.close()


@pytest.mark.asyncio
async def test_an_unlisted_server_still_fails_when_its_ports_are_taken(tmp_path):
    first = free_run(EXTRA_SERVER_PORTS + 1)
    holders = []
    for port in range(first, first + EXTRA_SERVER_PORTS + 1):
        holder = socket.socket()
        holder.bind(('127.0.0.1', port))
        holder.listen(1)
        holders.append(holder)
    server = FoxMCPServer(port=first, start_mcp=False)
    try:
        task = await started(server)
        with pytest.raises(OSError):
            await task
        assert server.registry_file is None
    finally:
        for holder in holders:
            holder.close()


# FOXMCP-3: a --stdio server stops, and so drops its registry file, once the
# client that launched it is gone, even if uvx keeps its stdin open
@pytest.mark.asyncio
async def test_a_stdio_server_keeps_running_while_its_client_does():
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(server_module.wait_for_parent_to_end(os.getppid(), 0.01), 0.2)


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == 'win32', reason="Windows never reparents, and ignores a pid's low bits")
async def test_a_stdio_server_stops_once_it_is_reparented():
    await asyncio.wait_for(server_module.wait_for_parent_to_end(os.getppid() + 1, 0.01), 1)


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == 'win32', reason="Windows holds a handle instead; see the next test")
async def test_a_stdio_server_stops_once_its_client_has_exited(monkeypatch):
    # A parent that exits before its orphan is reparented
    monkeypatch.setattr(server_module, 'process_is_running', lambda pid: False)
    await asyncio.wait_for(server_module.wait_for_parent_to_end(os.getppid(), 0.01), 1)


@pytest.mark.asyncio
async def test_a_stdio_server_on_windows_stops_when_the_watched_process_exits():
    if sys.platform != 'win32':
        pytest.skip("Windows only: it holds the client's process handle")
    # 259 is also what Windows reports for a process still running
    child = await asyncio.create_subprocess_exec(sys.executable, '-c', 'import time, sys; time.sleep(0.5); sys.exit(259)')
    await asyncio.wait_for(server_module.wait_for_parent_to_end(child.pid, 0.05), 5)
    await child.wait()
