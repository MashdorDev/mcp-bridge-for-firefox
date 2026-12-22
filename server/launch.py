"""Find and start Firefox, for an agent that finds no browser connected (#97)"""

import os
import shutil
import subprocess
import sys
from typing import List, Optional

# Where installers put Firefox when it is not on PATH, which on Windows and macOS
# it usually is not
WINDOWS_PLACES = [
    os.path.join(os.environ.get('ProgramFiles', r'C:\Program Files'), 'Mozilla Firefox', 'firefox.exe'),
    os.path.join(os.environ.get('ProgramFiles(x86)', r'C:\Program Files (x86)'), 'Mozilla Firefox', 'firefox.exe'),
    os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Mozilla Firefox', 'firefox.exe'),
]
MAC_PLACES = [
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    os.path.expanduser('~/Applications/Firefox.app/Contents/MacOS/firefox'),
]


def _windows_app_path() -> Optional[str]:
    """Where the Firefox installer registered firefox.exe, wherever it was installed to"""
    import winreg
    for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        try:
            with winreg.OpenKey(root, r'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\firefox.exe') as key:
                path = winreg.QueryValue(key, None)
        except OSError:
            continue
        if path and os.path.isfile(path.strip('"')):
            return path.strip('"')
    return None


def find_firefox() -> Optional[str]:
    """The Firefox program to start: FOXMCP_FIREFOX, then PATH, then where installers put it"""
    chosen = os.environ.get('FOXMCP_FIREFOX', '').strip()
    if chosen:
        return chosen if os.path.isfile(chosen) else None
    on_path = shutil.which('firefox')
    if on_path:
        return on_path
    if sys.platform == 'win32':
        places = [_windows_app_path()] + WINDOWS_PLACES
    elif sys.platform == 'darwin':
        places = MAC_PLACES
    else:
        places = []
    return next((p for p in places if p and os.path.isfile(p)), None)


def firefox_command(program: str, profile: Optional[str]) -> List[str]:
    # -P with a name opens that profile; with none Firefox opens the default one,
    # or a window in it when it is already running
    return [program] + (['-P', profile] if profile else [])


def start_firefox(profile: Optional[str] = None) -> str:
    """Start Firefox apart from this server, so it stays open when the server exits

    Returns the program started. Raises FileNotFoundError when there is no Firefox
    to start, and OSError when it would not start.
    """
    program = find_firefox()
    if not program:
        raise FileNotFoundError(
            "Found no Firefox to start: not on PATH or where its installer puts it. "
            "Set FOXMCP_FIREFOX to the path of the firefox program")
    options = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL,
               'close_fds': True}
    if sys.platform == 'win32':
        options['creationflags'] = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        options['start_new_session'] = True
    subprocess.Popen(firefox_command(program, profile), **options)
    return program


def firefox_running() -> bool:
    """Whether any Firefox is running, whose add-on may just not have found this server yet"""
    if sys.platform == 'win32':
        command = ['tasklist', '/FI', 'IMAGENAME eq firefox.exe', '/NH']
    else:
        command = ['pgrep', '-x', 'firefox']
    try:
        out = subprocess.run(command, capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.TimeoutExpired):
        return False
    return 'firefox' in out.lower() if sys.platform == 'win32' else bool(out.strip())
