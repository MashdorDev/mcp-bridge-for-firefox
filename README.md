# MCP Bridge for Firefox

<img src="docs/images/icon-512.png" width="96" align="right" alt="">

Let Claude, Cursor or any MCP client use your everyday Firefox. The agent can read pages, click, type, upload files and whole folders, and take screenshots, in the tabs you already have open and signed in.

It is a regular Firefox add-on plus a small local MCP server. Firefox does **not** run in automation mode: no `navigator.webdriver`, no striped address bar, no special launch flags. Tools built on Marionette or WebDriver BiDi (Playwright, Selenium, firefox-devtools-mcp) need those, and sites with bot checks notice.

Based on [FoxMCP](https://github.com/ThinkerYzu/foxmcp) by ThinkerYzu (MIT). The interaction, overlay, upload and reconnect changes are also offered upstream as pull requests.

[![21-second demo: Claude types into Wikipedia in a normal Firefox tab, its tabs are marked and listed, and you choose what it may do](docs/media/launch.gif)](docs/media/launch.mp4)

[Watch the video with sound (MP4, 21 s)](docs/media/launch.mp4)

| | | |
|---|---|---|
| ![Claude types into Wikipedia in a normal Firefox tab; callouts point at the tab ring, its cursor, the status line, the toolbar count and the glowing border](docs/images/screenshots/amo/1-see-it-work.png) | ![How it works: your AI client, a small MCP server on your computer, this add-on, your tabs](docs/images/screenshots/amo/2-how-it-works.png) | ![A real hover opens Wikipedia's own link preview](docs/images/screenshots/amo/3-real-input.png) |
| ![The toolbar popup lists every tab the agent works in, with a Release button for each](docs/images/screenshots/amo/4-tabs-marked.png) | ![The options page: pause the agent, and Run scripts in pages starts off](docs/images/screenshots/amo/5-permissions.png) | |

## What it can do

- **Read and act on pages:** list a page's interactive elements with stable refs, then click, double-click, type into and press keys on them. Typing works with React and Vue inputs.
- **Upload files and folders:** put a local file or a whole folder on a page's file input. Folders keep their structure where the site supports folder upload, and buttons that open a file dialog are handled without the dialog.
- **See what it's doing:** while the agent acts on a tab, an orange border, a label and a moving cursor show it. They fade when it stops and stay out of screenshots.
- **Tabs, windows, navigation, screenshots, history, bookmarks** and **network request monitoring**, from FoxMCP.
- **Any MCP client:** Claude Code, Claude Desktop, Cursor, VS Code, Codex, Gemini CLI and others.

## Several Firefox profiles

Run the add-on in as many profiles as you like. All of them connect to the one
server; `browsers_list` shows them and `browsers_select` picks the one the agent
works in. Set each profile's name on the add-on's options page. Details:
[docs/configuration.md](docs/configuration.md#several-firefox-profiles).

## Thunderbird

A separate add-on in [`thunderbird/`](thunderbird/) connects Thunderbird to the
same server, as one more entry in `browsers_list`. It can capture the whole
Thunderbird window, read mail (accounts, folders, search, one message with its
headers and body) without changing any, click and type in Thunderbird's own
interface with a visible cursor, read its error console, and update local add-on
builds. Clicking and add-on updates each need a switch in the add-on's options. It pairs with the server through a shared token
before answering anything. Setup: [docs/thunderbird.md](docs/thunderbird.md).

## Install

### 1. The add-on

Install **[MCP Bridge for Firefox](https://addons.mozilla.org/firefox/addon/mcp-bridge-for-firefox/)** from Firefox Add-ons. Firefox keeps it up to date from there.

From 1.15.0, a new install starts with **Run scripts in pages** turned off, so `content_execute_script`, `page_fetch_json` and `content_execute_predefined` are refused until you tick it in the add-on's options (about:addons). Everything else works without it. A profile that used an earlier version keeps it on.

### 2. The MCP server

The server runs inside your AI client, which starts it when a session starts. Nothing to clone.

**Easiest: ask Claude Code.** Tell it "set up MCP Bridge for Firefox from github.com/MashdorDev/mcp-bridge-for-firefox". It follows the steps below. The add-on's toolbar popup offers the same request, ready to copy, whenever it has no server to talk to.

**As a Claude Code plugin**, from the `/plugin` menu, or in a terminal:

```bash
claude plugin marketplace add MashdorDev/mcp-bridge-for-firefox
claude plugin install firefox@mcp-bridge-for-firefox
```

**Or register the server directly** (needs [uv](https://docs.astral.sh/uv/)):

```bash
claude mcp add firefox -- uvx --from git+https://github.com/MashdorDev/mcp-bridge-for-firefox@v1.17.0 mcp-bridge-for-firefox --stdio
```

Either way, the browser tools appear only in a new Claude Code session: quit and start it again (`claude --continue` keeps the conversation). Reconnecting under `/mcp` is not enough. A session that was already running never picks up the new tools, even while `claude mcp list` shows the server as connected.

<details>
<summary>Steps for an AI agent setting this up</summary>

1. Make sure `uv` is installed (`uv --version`). If not, install it: `curl -LsSf https://astral.sh/uv/install.sh | sh` on macOS and Linux, `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"` on Windows.
2. Install the plugin: `claude plugin marketplace add MashdorDev/mcp-bridge-for-firefox`, then `claude plugin install firefox@mcp-bridge-for-firefox`. If plugins are not available, run the `claude mcp add firefox -- uvx ...` command above instead.
3. Check that `claude mcp list` shows the firefox server.
4. Tell the person to install the Firefox add-on if they have not (step 1), and to start a new Claude Code session (`claude --continue` keeps the conversation). The tools do not load into the session that installed the plugin, so do not keep retrying or searching for them there.

</details>

Any client that reads an `mcp.json` (Cursor, Claude Desktop, VS Code):

```json
{
  "mcpServers": {
    "firefox": {
      "command": "uvx",
      "args": ["--from", "git+https://github.com/MashdorDev/mcp-bridge-for-firefox@v1.17.0", "mcp-bridge-for-firefox", "--stdio"]
    }
  }
}
```

To run it from a clone instead (Python 3.10 or newer):

```bash
git clone https://github.com/MashdorDev/mcp-bridge-for-firefox.git
cd mcp-bridge-for-firefox
python -m venv venv
venv/bin/pip install .                                  # Windows: venv\Scripts\pip
claude mcp add firefox -- /path/to/mcp-bridge-for-firefox/venv/bin/mcp-bridge-for-firefox --stdio
```

The add-on connects to the server on `localhost:8765` and keeps retrying while none is running, so start order doesn't matter. It pairs with the server by itself: the server creates `~/.foxmcp/pairing-token` and sets this computer up so Firefox can read it (native messaging), and from then on Firefox answers only a server that proves it holds the same token. Nothing to paste. See [Pairing](docs/configuration.md#pairing). Each Claude session starts its own server; the second one takes the next free port, later ones any free port, and each lists itself in `~/.config/mcp-bridge-for-firefox/servers/`. The add-on connects to all of them, so any number of sessions can use the browser at once. See [docs/configuration.md](docs/configuration.md).

## Privacy

The add-on sends page content, tab URLs, bookmarks, history and network activity only to the MCP server on your own machine, and only when your AI client asks for it. From there it goes to the AI client you connected, and to that client's provider. Nothing is sent to us. See [PRIVACY.md](PRIVACY.md).

Use it with AI clients you trust, and consider a separate Firefox profile for agent work.

## Docs

- [Tools reference](docs/api-reference.md)
- [Configuration](docs/configuration.md)
- [Thunderbird](docs/thunderbird.md)
- [Protocol between server and add-on](docs/protocol.md)
- [Architecture](docs/architecture.md)
- [Security model](SECURITY.md)

## Limits

- Clicks and typing are synthetic events. Most sites accept them; a few ignore them, such as some login forms and anti-bot checks.
- Pages Firefox protects from add-ons (`about:` pages, addons.mozilla.org) can't be driven.
- Uploads stream through the local connection in 512 KB chunks: fine for project files, slow for multi-gigabyte ones.

## Permission prompts in Claude Code

Auto mode judges each call by what it can see, so a raw script gets the worst reading, and one refusal makes it stricter on the next few calls. The named tools (`content_read`, `content_wait_for`, `content_dialogs`, `content_select_option`) cover most of what scripts were used for. For the rest, ask rules are checked first, so you get a prompt in place of a refusal:

```json
{
  "permissions": {
    "ask": [
      "mcp__firefox__content_execute_script",
      "mcp__firefox__page_fetch_json",
      "mcp__firefox__content_click",
      "mcp__firefox__content_type",
      "mcp__firefox__content_press_key"
    ]
  }
}
```

## License

MIT. See [LICENSE](LICENSE). Copyright notices from FoxMCP are kept in the source files.
