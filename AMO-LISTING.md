# AMO listing

The copy on addons.mozilla.org for MCP Bridge for Firefox ([listing](https://addons.mozilla.org/firefox/addon/mcp-bridge-for-firefox/), id `foxmcp@dorzairi.dev`). Taken from the public AMO API on 2026-12-23, when 1.18.1 was live, with two corrections the live copy still needs (see "Changes from the live listing"). Edit this file first, then paste into the AMO form, so the two stay in step.

## Name

`MCP Bridge for Firefox`, slug `mcp-bridge-for-firefox`.

## Summary (max 250 chars)

139 characters, the same as the manifest's `description`:

Let Claude, Cursor or any MCP client use your Firefox: read pages, click, type, upload files and take screenshots, with no automation mode.

## Description

AMO renders links and line breaks but not headings, so section titles are lines ending in a colon. Paste this as is:

```text
Watch the 21-second demo: https://github.com/MashdorDev/mcp-bridge-for-firefox#readme

MCP Bridge for Firefox lets an AI agent work in the Firefox you already use, in tabs you are already signed in to. It is this add-on plus a small MCP server that runs on your own computer, started by your AI client (Claude Code, Claude Desktop, Cursor, VS Code, Codex and others).

Firefox stays a normal browser. There is no automation mode, no striped address bar and no special launch flags, so sites see the same Firefox you do.

What the agent can do:
- Read a page as text or as a list of its buttons, links and fields, then click, type and press keys on them
- Put files and whole folders on upload fields
- Open, switch, group and close tabs, navigate, take screenshots
- Read history and bookmarks and watch network requests, if you allow it

You can see what it does:
While the agent works in a tab, a glowing border, a cursor and a short line saying what it is doing ("Reading the page", "Typing the reply") show on the page, and a ring pulses on the tab's icon. None of it appears in screenshots.

You stay in charge:
Pause the agent from the toolbar button at any time. The options page has eleven switches for what it may do (read, click and type, uploads, clipboard, tabs, windows, history, bookmarks, network, downloads, scripts), a list of sites it must never touch, and whether it may use private windows. Running scripts that an agent sends starts turned off, and only you can turn it on.

Nothing leaves your computer:
The add-on talks only to the MCP server on localhost (port 8765 by default). It has no analytics. What the agent reads goes to the AI client you connected, under that client's own terms. Error reports, off unless you turn them on, tell the developer which action failed and never include a page, an address or anything the agent sent.

Setup:
In Claude Code: claude plugin marketplace add MashdorDev/mcp-bridge-for-firefox, then claude plugin install firefox@mcp-bridge-for-firefox. Other clients and full instructions are on GitHub. The toolbar popup shows the setup line when no server is connected.

Open source under the MIT license, based on FoxMCP by ThinkerYzu.
```

### Changes from the live listing

- "ten switches" became eleven: 1.18.0 added "See downloads and where they were saved".
- "It has no analytics and sends nothing to the developer" was true until 1.17.0 added opt-in error reports. The new last sentence of that section says what a report holds, in the words of [PRIVACY.md](PRIVACY.md).

## Listing details

- Category: Web Development. No tags.
- Homepage and support site: https://github.com/MashdorDev/mcp-bridge-for-firefox. No support email.
- License: MIT.
- `amo-metadata.json` holds the summary, category, license and reviewer notes. The release workflow's AMO job passes it to `web-ext sign --amo-metadata` through `scripts/release-notes.sh <version> --amo amo-metadata.json`, which adds the CHANGELOG section as the version's release notes and fills in `<this version>` in the reviewer notes. Signing by hand, run that script and pass its output the same way.
- Privacy policy: the listing has one. Keep it the same as [PRIVACY.md](PRIVACY.md), which covers the opt-in error reports since 1.17.0.

## Screenshots

AMO shows the five 1280x800 slides in `docs/images/screenshots/amo/`, in the order and with the captions in its README. They show browser chrome and the agent overlay, which the add-on's own captures cannot (the overlay hides from them), so they stay. `store/` holds two more screenshots, the promo tile and the marquee, made by `tools/capture.py` (see `store/README.md`).
