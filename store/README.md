# Store assets

Store-sized images made from the real add-on by `tools/capture.py`: two 1280x800 screenshots, the 440x280 promo tile and the 1400x560 marquee. The listing copy is in [AMO-LISTING.md](../AMO-LISTING.md). The five slides AMO shows now are in `docs/images/screenshots/amo/`.

```bash
make setup                          # once: the venv the test suite uses
venv/bin/python tools/capture.py    # --only=popup,options,tile,marquee for some of them
```

Set `FIREFOX_PATH` if Firefox is not on `PATH`. The script starts the bridge's server and a headless Firefox with this tree's add-on, as the integration tests do, at twice the usual pixel density. An agent reads the two made-up pages in `src/site/` (served on 127.0.0.1), so the popup lists real agent tabs, and the add-on's own `tabs_capture_screenshot` captures the popup and the options page, each in a window of its own. `src/screenshot.html`, `src/promo-tile.html` and `src/marquee.html` frame those captures (query string: `img`, `top`, `width`, `height`, `zoom`, `caption`, `sub`), and Firefox's `--screenshot` renders each one at the exact size. Raw captures go to `.context/capture/`.

| File | Shows |
|---|---|
| screenshot-1-popup.png | The toolbar popup, connected, with the two tabs the agent is working in |
| screenshot-2-permissions.png | The options page's switches for what the agent may do, with Run scripts in pages off |
| promo-tile-440x280.png | Icon, name and the top of the popup |
| marquee-1400x560.png | Icon, name, the summary and the popup |

The captures show the test server's port (`ws://localhost:<port>`) where a person sees `ws://localhost:8765`, and the options capture starts at "What the agent may do", below the notice the test setup's port puts on the page.
