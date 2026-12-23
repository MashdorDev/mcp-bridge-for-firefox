"""Store screenshots, promo tile and marquee, captured from the real add-on.

  venv/bin/python tools/capture.py [--only=popup,options,tile,marquee]

store/README.md says what it makes and how. Repo-only: none of it is packaged.
"""
import argparse
import asyncio
import functools
import http.server
import os
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / 'tests'))
import test_imports  # noqa: E402,F401  (puts the repo root on sys.path)
from firefox_test_utils import FirefoxTestManager, resolve_firefox_path  # noqa: E402
from mcp_client_harness import DirectMCPTestClient  # noqa: E402
from port_coordinator import coordinated_test_ports  # noqa: E402
from server.native_host import ensure_pairing_token  # noqa: E402
from server.server import FoxMCPServer  # noqa: E402
from test_config import FIREFOX_TEST_CONFIG  # noqa: E402

STORE = REPO / 'store'
SRC = STORE / 'src'
RAW = REPO / '.context' / 'capture'
SCALE = 2  # captures at 2x, so the 1x store images downscale them rather than blur them up
# Tall enough for the options page's "What the agent may do" switches
CAPTURE_WINDOW = (1280, 1000)
POPUP_WIDTH = 320
POPUP_HEIGHT = 452  # the whole popup, with two agent tabs listed
OPTIONS_TOP = 172

SITES = [
    ('expenses.html', 'content_get_text'),
    ('flights.html', 'content_snapshot'),
]


class StoreFirefox(FirefoxTestManager):
    """The suite's Firefox, at twice the pixel density"""

    def _start_firefox(self, headless=True, wait_for_startup=True):
        with open(os.path.join(self.profile_dir, 'user.js'), 'a') as prefs:
            prefs.write(f'\nuser_pref("layout.css.devPixelsPerPx", "{SCALE}.0");\n')
        return super()._start_firefox(headless=headless, wait_for_startup=wait_for_startup)


async def call(client, name, args=None):
    result = await client.call_tool(name, args or {})
    if not result.get('success', False):
        raise RuntimeError(f'{name} failed: {result}')
    return result.get('content', '')


def tab_id(created):
    return int(created.split('ID ', 1)[1].split(' ', 1)[0])


async def capture(firefox_path, wanted):
    """Raw captures of the popup and the options page, at 2x"""
    RAW.mkdir(parents=True, exist_ok=True)
    # The add-on cannot open file:// pages, so the made-up sites are served locally
    site = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(
        http.server.SimpleHTTPRequestHandler, directory=str(SRC / 'site')))
    threading.Thread(target=site.serve_forever, daemon=True).start()
    with coordinated_test_ports() as (ports, coord_file):
        # The token this computer's Firefox reads over native messaging, as the integration tests hold
        server = FoxMCPServer(host='localhost', port=ports['websocket'], mcp_port=ports['mcp'], start_mcp=True,
                              pairing_token=ensure_pairing_token())
        server_task = asyncio.create_task(server.start_server())
        firefox = StoreFirefox(firefox_path=firefox_path, test_port=ports['websocket'], coordination_file=coord_file)
        try:
            if not firefox.setup_and_start_firefox(headless=True, skip_on_failure=False):
                raise RuntimeError('Firefox did not start with the add-on')
            if not await firefox.async_wait_for_extension_connection(
                    timeout=FIREFOX_TEST_CONFIG['extension_connect_timeout'], server=server):
                raise RuntimeError('The add-on did not connect')
            client = DirectMCPTestClient(server.mcp_tools)
            await client.connect()

            first = None
            for page, action in SITES:
                created = await call(client, 'tabs_create', {
                    'url': f'http://127.0.0.1:{site.server_port}/{page}', 'active': True})
                first = first or tab_id(created)
                await asyncio.sleep(1)
                await call(client, action, {'tab_id': tab_id(created)})

            # Any page of the add-on will do to learn its moz-extension:// address. The
            # profile gets a name, as a person would give it in the options, and scripts
            # go back to off, where a new install starts (the test setup turns them on).
            base = await call(client, 'content_execute_script', {'tab_id': first, 'code': (
                "browser.storage.local.set({browserName: 'Personal', allowScripts: false});"
                "return browser.runtime.getURL('');")})
            base = base[base.index('moz-extension://'):].split()[0].rstrip('/"\'') + '/'

            for name, path in [('popup', 'popup/popup.html'), ('options', 'options.html')]:
                if name not in wanted:
                    continue
                # A window of its own: a tab the agent opened would be listed in the popup as one it works in
                created = await call(client, 'create_window', {
                    'url': base + path, 'width': CAPTURE_WINDOW[0], 'height': CAPTURE_WINDOW[1]})
                window = int(created.split('(ID ', 1)[1].split(')', 1)[0])
                await asyncio.sleep(2)  # the popup asks the background for its tabs
                await call(client, 'tabs_capture_screenshot', {
                    'window_id': window, 'filename': str(RAW / f'{name}.png')})
                print('captured', name)
        finally:
            firefox.cleanup()
            await server.shutdown(server_task)
            site.shutdown()


def render(firefox_path, page, params, size, out):
    """One store/src page at exactly the store's size, through Firefox's own --screenshot"""
    url = (SRC / page).as_uri() + '?' + urllib.parse.urlencode(params)
    with tempfile.TemporaryDirectory(dir=RAW) as profile:
        subprocess.run([firefox_path, '-headless', '-no-remote', '-profile', profile,
                        '--window-size', f'{size[0]},{size[1]}', '--screenshot', str(out), url],
                       check=True, timeout=120, capture_output=True)
    print('wrote', out.relative_to(REPO))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--only', default='popup,options,tile,marquee')
    wanted = set(parser.parse_args().only.split(','))
    firefox_path = resolve_firefox_path()
    if not firefox_path:
        sys.exit('Firefox not found; set FIREFOX_PATH to the binary')

    # The tile and marquee reuse the popup's last capture
    if {'popup', 'options'} & wanted:
        asyncio.run(capture(firefox_path, wanted))

    popup = {'img': (RAW / 'popup.png').as_uri(), 'width': POPUP_WIDTH, 'height': POPUP_HEIGHT, 'scale': SCALE}
    # From "What the agent may do" down, below the notice the test setup's port puts on the page
    options = {'img': (RAW / 'options.png').as_uri(), 'top': OPTIONS_TOP, 'width': 680, 'height': 560, 'scale': SCALE}
    shots = [
        ('popup', 'screenshot-1-popup.png', popup, 1.2, 'Every tab the agent works in, *listed*',
         'See what it is doing in each one. Release a tab or pause the agent from the toolbar.'),
        ('options', 'screenshot-2-permissions.png', options, 1, 'You choose what the agent *may do*',
         'A switch for each kind of action, sites it must never touch, and scripts start off.'),
    ]
    for name, filename, image, zoom, caption, sub in shots:
        if name in wanted:
            render(firefox_path, 'screenshot.html', {**image, 'zoom': zoom, 'caption': caption, 'sub': sub},
                   (1280, 800), STORE / filename)
    if 'tile' in wanted:
        render(firefox_path, 'promo-tile.html', popup, (440, 280), STORE / 'promo-tile-440x280.png')
    if 'marquee' in wanted:
        render(firefox_path, 'marquee.html', popup, (1400, 560), STORE / 'marquee-1400x560.png')


if __name__ == '__main__':
    main()
