/*
 * MCP Bridge for Firefox - welcome page, opened once on install
 * Licensed under the MIT License - see LICENSE file for details
 *
 * Says how to connect an MCP client, and turns green once one has.
 */

const $ = id => document.getElementById(id);
const version = browser.runtime.getManifest().version;
const STATUS_INTERVAL_MS = 2000;

// The same request the popup offers when nothing is connected
$('setupRequest').textContent = 'Set up MCP Bridge for Firefox from github.com/MashdorDev/mcp-bridge-for-firefox';
// Pinned to this add-on's release, as the README pins it, so the server speaks the same protocol
$('mcpJson').textContent = JSON.stringify({
  mcpServers: {
    firefox: {
      command: 'uvx',
      args: ['--from', `git+https://github.com/MashdorDev/mcp-bridge-for-firefox@v${version}`, 'mcp-bridge-for-firefox', '--stdio'],
    },
  },
}, null, 2);
$('version').textContent = `Version ${version}`;

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    await navigator.clipboard.writeText($(button.dataset.copy).textContent);
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
  });
}

$('settings').addEventListener('click', () => browser.runtime.openOptionsPage());

async function showStatus() {
  const status = await browser.runtime.sendMessage({ action: 'getConnectionStatus' }).catch(() => ({ connected: false }));
  $('dot').classList.toggle('on', status.connected);
  $('statusText').textContent = status.connected
    ? 'Connected. Your AI client can use this Firefox now.'
    : 'No server connected yet';
}

showStatus();
setInterval(showStatus, STATUS_INTERVAL_MS);
