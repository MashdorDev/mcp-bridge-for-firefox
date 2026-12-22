# FoxMCP API Reference

Complete reference for all MCP tools and browser functions available through FoxMCP.

## Available MCP Tools

All 51 tools are offered by default. Each section below corresponds to a *group*
that `--disable-tools` can leave unregistered, which is how you shrink what an MCP
client carries in its context. The group name is the tool-name prefix, not the
heading: Tab Management is `tabs`, Web Request Monitoring is `requests`, Debugging
Tools is `debug`. Window Management is the exception: its group is `windows`, but
its tools are named `create_window`, `list_windows` and so on. `--enable-tools` takes the tool names below, for keeping one
tool out of a group you disabled. See
[configuration.md](configuration.md#reducing-the-tool-surface) for the full list
and what each group costs.

### Errors

A tool that fails is reported to the client as an MCP error: the result has
`isError` set, and its text says what went wrong, usually with the extension's own
reason ("Failed to type: ...", or a refusal such as `"Click, type and press keys"
is turned off in this browser's MCP Bridge settings.`). Clients that check
`isError` stop there instead of moving on after a step that never happened.

### The `status` argument

The 20 tools that act in a tab take an optional `status`: a few words in the
first person, such as `"Reading the board"`, shown on the overlay of the tab the
agent works in. It is cut at 80 characters. Without one, the overlay names the
action ("Reading this page"). The tools are `tabs_create`, `tabs_close`,
`tabs_switch`, `tabs_release`, `navigation_reload`, `navigation_go_to_url`, every
`content_*` tool and `requests_start_monitoring`. The other tools do not offer
it, which keeps the tool list shorter.

### Tab Management
- `tabs_list(window_id=None)` - List open tabs, in every window or in one window
  - Each line ends with `[window {window_id}, index {index}]`; the index is the tab's
    position in its window, counting from 0
- `tabs_create(url, active=True, pinned=False, window_id=None)` - Create new tab (optionally in specific window)
- `tabs_close(tab_id)` - Close specific tab
- `tabs_switch(tab_id)` - Switch to specific tab
- `tabs_release(tab_id)` - Say the agent is done with a tab, so the overlay, cursor and
  tab marker leave it
  - Until then the overlay stays up. It also clears when the agent's session ends, or
    after the idle time set on the add-on's options page (5 minutes by default)
- `tabs_move(tab_ids, window_id=None, index=-1)` - Move tabs to a position, optionally into another window
  - `tab_ids` takes one ID, a list, or a JSON string such as `"[12, 15]"`
  - `index` is the destination, counting from 0; `-1` is the end
  - Without `window_id`, tabs are reordered within the window they are in
  - Reports `Moved {n} of {m}`: Firefox refuses some moves silently, chiefly moving an
    unpinned tab in front of a pinned one, and a refused tab is absent from the result
- `tabs_group(tab_ids, group_id=None, title=None, color=None)` - Group tabs into a new group, or into an existing one
  - Without `group_id`, the new group goes in the first tab's window, and tabs from other
    windows move there
  - Reports `Tabs grouped into group {id}`; see [Tab groups](#tab-groups)
- `tabs_ungroup(tab_ids)` - Take tabs out of their group
- `tabs_groups_update(group_id, title=None, color=None, collapsed=None)` - Change a group's title, colour or collapsed state
- `tabs_groups_query(window_id=None, title=None, color=None, collapsed=None)` - List tab groups and their IDs
- `tabs_capture_screenshot(filename=None, window_id=None, format="png", quality=90, tab_id=None)` - Capture a tab
  - With no `tab_id` or `window_id` it captures the tab the agent last acted on, even in the background, not the window that has focus
  - Without `filename` the image itself comes back, for the client to show the model
  - With `filename` it is saved and the result gives the full path; a bare name goes
    to `<temp>/mcp-bridge-for-firefox/screenshots/`, not the server's working folder
  - Automatically adds file extension (.png/.jpeg) if not provided

### History Operations
- `history_query(query, max_results=50)` - Search browser history
- `history_get_recent(count=10)` - Get recent history items
- `history_delete_item(url)` - Delete specific history item

### Bookmark Management
- `bookmarks_list(folder_id=None)` - List bookmarks from all folders or a specific folder
  - Returns formatted text with folder (📁) and bookmark (🔖) entries
  - Each item includes unique ID and parent folder ID for navigation
  - When `folder_id` is provided, returns only direct children of that folder
- `bookmarks_search(query)` - Search bookmarks by title or URL
  - Returns formatted text with matching bookmark entries including ID and parent folder ID
- `bookmarks_create(title, url, parent_id=None)` - Create bookmark
- `bookmarks_create_folder(title, parent_id=None)` - Create bookmark folder
- `bookmarks_update(bookmark_id, title=None, url=None)` - Update bookmark or folder title/URL
- `bookmarks_delete(bookmark_id)` - Delete bookmark

### Navigation Control
- `navigation_back(tab_id)` - Navigate back in tab
- `navigation_forward(tab_id)` - Navigate forward in tab
- `navigation_reload(tab_id, bypass_cache=False)` - Reload tab
- `navigation_go_to_url(tab_id, url)` - Navigate to URL

### Content Access
- `content_get_text(tab_id, max_length=20000)` - Extract page text content
  - `max_length`: Most characters to return (default: 20000; null for all)
- `content_get_html(tab_id)` - Get page HTML source
- `content_execute_script(tab_id, code)` - Execute JavaScript directly
- `content_snapshot(tab_id, max_elements=300)` - List visible interactive elements, each with a ref
- `content_click(tab_id, ref=None, selector=None, double_click=False, right_click=False, x=None, y=None, text=None)` - Click an element by ref, selector or visible text, or a point
  - `text` finds the element the way a person points at it: its label, aria-label,
    placeholder or text, preferring what is visible, an exact name, and something
    clickable
  - The result says what the click changed: a new address, a menu or dialog
    opening or closing, the caret moving into a field, the element expanding or
    getting checked, or that none of these happened
  - When a selector matches several elements, the first visible one is used
  - `right_click` opens the page's context menu
  - `x` and `y` click a point in the visible page (CSS pixels from the top left)
    instead of an element, for canvases such as a Miro board
- `content_read(tab_id, ref=None, selector=None, text=None, max_length=20000)` - The text of one element, such as a side panel or a table; a form field gives its value
- `content_wait_for(tab_id, selector=None, text=None, title=None, gone=False, timeout=10)` - Wait until an element shows, or text is on the page or in its title, or with `gone` until it isn't. Keeps waiting across a navigation
- `content_dialogs(tab_id)` - The dialogs open on a page with their buttons, including an invisible one or a backdrop taking the page's clicks, and which have nothing but a title and a close control, so may never have loaded
- `content_list_downloads(limit=10)` - The newest downloads, each with its state, size, source URL and the full path it was saved to. Downloads from private windows are left out
- `content_wait_for_download(url_contains=None, download_id=None, started_within=10, timeout=60)` - Wait for a download to finish and say where it was saved. Call it right after the click that starts it: it takes the newest download that started from `started_within` seconds before the call on, even one that already finished, but never one an earlier wait already returned, and says so if that download is cleared from Firefox's list. A paused download counts as still going. Run one wait at a time: two at once would both take the newest download. `timeout` is at most 600
- `content_select_option(tab_id, option, ref=None, selector=None, text=None, timeout=5)` - Choose an option in a native or custom dropdown
- `page_fetch_json(tab_id, path, max_length=20000)` - A GET to the page's own http(s) origin, with its sign-in. A site's GET route that changes something still does. Needs "Run scripts" in the add-on's settings
- `content_execute_script` takes `page_realm=True` to run among the page's own scripts, for page objects the isolated realm can't iterate, unless the page's security policy forbids it
- `content_scroll(tab_id, delta_y=600, delta_x=0, ref=None, selector=None, x=None, y=None, text=None)` - Scroll whatever scrolls at an element or point, including inner containers
- `content_hover(tab_id, ref=None, selector=None, x=None, y=None, text=None)` - Move the mouse onto an element or a point without clicking
  - Opens hover menus and shows tooltips or buttons that only appear on hover
- `content_drag(tab_id, from_ref=None, from_selector=None, from_x=None, from_y=None, to_ref=None, to_selector=None, to_x=None, to_y=None, button="left")` - Drag from one element or point to another and let go
  - Each end is an element (`*_ref` or `*_selector`) or a point (`*_x` with `*_y`)
  - For moving items on a board or canvas, reordering lists, dropping a card in a
    column, moving sliders
  - `button` is `"left"`, `"middle"` or `"right"`. Canvas apps pan the view with
    one of the other two held: Miro with the right button, Figma, draw.io and
    many maps with the middle one
- `content_type(tab_id, text, ref=None, selector=None, clear=True, submit=False, field=None)` - Type into an input or editable element
  - `field` names the field by its label, aria-label or placeholder instead of a ref or selector
  - Checks afterwards that the whole text arrived, and reports a short result as an error
  - Under real input a line break is typed as Shift+Enter, which adds a line in chat
    boxes where a plain Enter would send the message
- `content_press_key(tab_id, key, ref=None, selector=None, allow_clipboard=False)` - Press a key on an element, or on the focused one
  - Copy keys (`Control+c`, `Control+x`) say whether anything reached the clipboard
  - Paste keys (`Control+v`, `Shift+Insert`) go through only while the clipboard holds
    what the agent copied, so the person's own clipboard (a message, a password) never
    lands on a page by accident. `allow_clipboard=True` pastes it anyway, for when the
    person asked
  - `key` is a `KeyboardEvent.key` name such as `"Enter"`, `"Escape"` or `"Tab"`;
    under real input it can also be a combination such as `"Control+a"` or `"Shift+Tab"`
- `content_upload_files(tab_id, path, ref=None, selector=None, trigger_ref=None, trigger_selector=None)` - Put a local file or folder on a file input; a trigger fills the input a button would open
- `content_copy_image(tab_id=None, ref=None, selector=None, path=None)` - Put an image on the system clipboard as PNG, as the browser's "Copy Image" does
  - An image on a page (`tab_id` with `ref` or `selector`), or a local image file (`path`)
- `content_paste(tab_id, ref=None, selector=None, allow_clipboard=False)` - Paste the system clipboard into a page, as Ctrl+V would
  - The same guard as the paste keys: only what the agent copied, unless `allow_clipboard`
  - The page gets a real paste event carrying the clipboard's text or image. Firefox
    lets the extension paste only into a textarea; with no target, or another kind,
    the paste goes to the page as a whole
  - Miro ignores pastes it did not get from a person. To put an image on a Miro
    board, use `content_upload_files` on its "Upload from device"
- `content_execute_predefined(tab_id, script_name, script_args="")` - Execute predefined external scripts

### Web Request Monitoring
- `requests_start_monitoring(url_patterns, options=None, tab_id=None)` - Start monitoring web requests
  - `url_patterns`: List of URL patterns to monitor (e.g., `["https://api.example.com/*", "*/api/*"]`)
  - `options`: Optional configuration dict with capture settings
  - `tab_id`: Optional tab ID to monitor (if not provided, monitors all tabs)
  - Returns JSON with `monitor_id` and monitoring status
- `requests_stop_monitoring(monitor_id, drain_timeout=5)` - Stop monitoring
  - `monitor_id`: ID of the monitoring session to stop
  - `drain_timeout`: **ignored**: the monitor stops immediately
  - Returns JSON with stop status and statistics
  - Captured data outlives the monitor: the two tools below still answer afterwards
- `requests_list_captured(monitor_id)` - List captured request summaries
  - Returns JSON with array of request summaries (metadata only, no full content)
  - A request appears once it has completed, so a navigation started a moment ago
    is not in the list yet
  - `MONITOR_NOT_FOUND` for an id that never existed or has been cleared. Monitors
    are cleared when the client that started them disconnects, and when the
    extension loses its connection to the server
- `requests_get_content(monitor_id, request_id, include_binary=False, save_request_body_to=None, save_response_body_to=None)` - Get full request/response content
  - `include_binary`: **ignored**: non-text bodies never come back as content, only as a size
  - `save_request_body_to`, `save_response_body_to`: **ignored**: `saved_to_file` is always `null`
  - Returns JSON with response headers and both bodies. `request_headers` is always
    empty: no listener collects them

#### Real input

`content_click`, `content_hover`, `content_drag`, `content_type` and
`content_press_key` send real mouse and keyboard input when real input is on in
the add-on's settings: on Windows as messages to the tab's Firefox window, with
no setup and without moving the person's pointer; otherwise through Firefox's
remote control (WebDriver BiDi) when Firefox was started with
`--remote-debugging-port`. Pages cannot tell those events from a person's, so
canvas apps and menus that ignore scripted events accept them. The result then
ends in `(real input)`. Without either, the same tools fall back to events
dispatched by script.
`content_drag` on a page's own HTML5 drag-and-drop (draggable elements, links,
images) always uses the scripted drag, because Firefox's remote control starts
that kind of drag but never drops. See
[configuration.md](configuration.md#real-input).

See [web-request-monitoring.md](web-request-monitoring.md) for the options, the
pattern syntax, where captured data lives, and the full list of parameters that are
accepted and ignored.

#### What response body capture actually delivers

The `webRequest` API does not expose response bodies, so the extension taps the
response stream itself with `webRequest.filterResponseData`. That covers every
matching request, the document load included, and Firefox has already undone any
`Content-Encoding` by the time the bytes arrive, so what you get back is the
real body, not a compressed one.

**You get a body only if you asked for its content type.** `content` is filled
in when the response is text *and* its content type matches
`content_types_to_capture`, which defaults to
`["application/json", "text/plain"]`. An HTML page therefore returns no content
unless you pass `content_types_to_capture: ["text/html"]`. Binary responses
never return content, whatever you pass. In every one of these cases `included`
is `false`, `content` is `null`, and `note` says which reason applied.

**`size_bytes` is the whole body, even when `content` is not.** It counts the
bytes Firefox delivered, so it is right for a body dropped for its content type
and right for one cut short by `max_body_size`; `truncated` is what tells you
the `content` you were given is short of `size_bytes`. It is not read from
`Content-Length`, which compressed HTTP/2 responses routinely omit. `size_bytes` is `null` only when the response could
not be tapped at all: monitoring did not ask for bodies, or Firefox refused the
filter, which it does for a redirect and for a response served from its
alternate-data cache.

`requests_list_captured` is unaffected by any of this. Request metadata comes
from `webRequest` and is captured for every matching request.

### Window Management
- `list_windows(populate=True)` - List all browser windows with optional tab details
- `get_window(window_id, populate=True)` - Get specific window information
- `get_current_window(populate=True)` - Get current active window
- `create_window(url=None, window_type="normal", state="normal", focused=True, width=None, height=None, top=None, left=None, incognito=False)` - Create new browser window
  - Firefox always focuses a new window; with `focused=False`, focus goes back to the
    window that had it. The result ends in `(focused)` if the new window has focus
- `close_window(window_id)` - Close specific window
- `focus_window(window_id)` - Bring window to front and focus it
- `update_window(window_id, state=None, focused=None, width=None, height=None, top=None, left=None)` - Update window properties
  - `focused=False` is refused: Firefox cannot take focus away from a window. Call
    `focus_window` on the window that should have it

### Browser Selection Tools
Several Firefox profiles can be connected at once. Every other tool acts on the
active one, and tab, window and bookmark ids belong to that browser.
- `browsers_list()` - List connected browsers with name, id, add-on version, real input, display scale, and which is active
- `browsers_select(browser)` - Make a browser active, by its name (case-insensitive) or the start of its id
- `browsers_open(profile)` - Start Firefox when no browser is connected, or open another profile by name (as about:profiles lists it), wait up to 30 s for its add-on to connect, and act on it. Without a profile it opens the default one, and is refused while a browser is connected. Set `FOXMCP_FIREFOX` to the program's path when Firefox is not where its installer puts it
  - Running request monitors stay with the browser they were started in

### Debugging Tools
- `debug_websocket_status()` - Check browser extension connection status

## Usage Examples

### Basic Tab Operations
```python
# List all tabs
tabs = await client.call_tool("tabs_list")

# Create new tab
result = await client.call_tool("tabs_create", {"url": "https://example.com"})

# Take screenshot
screenshot = await client.call_tool("tabs_capture_screenshot", {"format": "png"})
```

### Gathering Tabs Into Their Own Window
```python
# Find the tabs to gather. Every window is listed, and each line ends with
# "[window {id}, index {n}]", so the tab IDs can be picked out of the listing.
listing = await client.call_tool("tabs_list")

# Open the window they are going to
window = await client.call_tool("create_window", {"url": "about:blank"})
window_id = int(re.search(r'ID (\d+)', window["content"]).group(1))

# Move them in, keeping the given order, appended at the end
await client.call_tool("tabs_move", {"tab_ids": [12, 15, 18], "window_id": window_id})

# Confirm they arrived, and nothing else came along
await client.call_tool("tabs_list", {"window_id": window_id})
```

The new window opens with a blank tab of its own, which stays until closed with
`tabs_close`. Its ID is in the scoped `tabs_list` above.

### Reordering Tabs
```python
# Move one tab to the front of its window
await client.call_tool("tabs_move", {"tab_ids": 12, "index": 0})

# Move several to the end, in the order given
await client.call_tool("tabs_move", {"tab_ids": [12, 15], "index": -1})
```

### History and Bookmarks
```python
# Search history
history = await client.call_tool("history_query", {"query": "python", "max_results": 10})

# List bookmarks
bookmarks = await client.call_tool("bookmarks_list")

# Create bookmark
bookmark = await client.call_tool("bookmarks_create", {
    "title": "Example Site",
    "url": "https://example.com"
})

# Create bookmark folder
folder = await client.call_tool("bookmarks_create_folder", {
    "title": "My Projects"
})

# Create bookmark in folder
bookmark = await client.call_tool("bookmarks_create", {
    "title": "Project Repository",
    "url": "https://github.com/example/project",
    "parent_id": "folder_id_here"
})

# Update bookmark title
await client.call_tool("bookmarks_update", {
    "bookmark_id": "bookmark_id_here",
    "title": "New Title"
})

# Update bookmark URL
await client.call_tool("bookmarks_update", {
    "bookmark_id": "bookmark_id_here",
    "url": "https://newsite.com"
})

# Rename a folder
await client.call_tool("bookmarks_update", {
    "bookmark_id": "folder_id_here",
    "title": "Renamed Folder"
})
```

### Content Interaction
```python
# Get page text (unlimited)
text = await client.call_tool("content_get_text", {"tab_id": 123})

# Get page text with length limit
text = await client.call_tool("content_get_text", {
    "tab_id": 123,
    "max_length": 1000
})

# Execute JavaScript
result = await client.call_tool("content_execute_script", {
    "tab_id": 123,
    "code": "document.title"
})

# Click a point on a canvas, saying what the agent is doing
await client.call_tool("content_click", {
    "tab_id": 123, "x": 640, "y": 360, "status": "Selecting the sticky note"
})

# Drag a card onto a column
await client.call_tool("content_drag", {
    "tab_id": 123, "from_ref": "r12", "to_selector": "#done-column"
})

# Move the view of a Miro board up and to the left
await client.call_tool("content_drag", {
    "tab_id": 123, "from_x": 700, "from_y": 600, "to_x": 400, "to_y": 300, "button": "right"
})

# Select all in the focused field (real input only)
await client.call_tool("content_press_key", {"tab_id": 123, "key": "Control+a"})

# Done with the tab: the overlay leaves it
await client.call_tool("tabs_release", {"tab_id": 123})
```

### Window Management
```python
# List all windows
windows = await client.call_tool("list_windows", {"populate": True})

# Create new window
window = await client.call_tool("create_window", {
    "url": "https://example.com",
    "width": 800,
    "height": 600
})

# Focus window
await client.call_tool("focus_window", {"window_id": 456})
```

### Tab groups

These are Firefox's own tab groups, and need Firefox 139 or later. None of the
four tools activates a tab or focuses a window.

```python
tabs_group(tab_ids=[12, 15], title="Research", color="blue")
# Tabs grouped into group 1789744400280043
tabs_group(tab_ids=18, group_id=1789744400280043)
tabs_groups_query(window_id=1)
# Tab groups (1 found):
# - ID 1789744400280043: Research - blue [window 1]
```

Group IDs are large numbers, not small counters like tab IDs. `tabs_group` reports
one only when it creates the group; `tabs_groups_query` finds any other.

Colours are `blue`, `cyan`, `grey`, `green`, `orange`, `pink`, `purple`, `red` and
`yellow`. Omitting `title` or `color` leaves it as it is, and `title=""` clears it.

Grouping and styling are two calls to Firefox. If the tabs are grouped but the title
or colour cannot be set, `tabs_group` still reports the group, and says what failed:

```
Tabs grouped into group 1789744400280043, but its title/colour could not be set:
<reason>. Retry the styling with tabs_groups_update.
```

What Firefox does on its own:
- A pinned tab is unpinned before it is grouped.
- Private and non-private tabs cannot share a group; the call fails.
- A group whose last tab leaves it is deleted.

For WebSocket protocol details, see [protocol.md](protocol.md).
