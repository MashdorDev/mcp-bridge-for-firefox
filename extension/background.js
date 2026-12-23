/*
 * FoxMCP Firefox Extension - Background Script
 * Copyright (c) 2024 FoxMCP Project
 * Licensed under the MIT License - see LICENSE file for details
 */

// SINGLE CONNECTION CONSTRAINT: Only one WebSocket connection to MCP server allowed
let websocket = null;
let isConnected = false;

// Opt-in crash reports (reporting.js); each checks the person's consent first
window.addEventListener('error', event => reportCrash(event.error));
window.addEventListener('unhandledrejection', event => reportCrash(event.reason));

// A new install opens the welcome page, which says how to connect an MCP
// client; an update leaves its version for the popup's what's-new note
// (whatsnew.js). Only a person's own install gets the page: a temporary
// add-on (web-ext) or one dropped into the profile (the test suite on CI)
// would put an extra tab in front of every test.
browser.runtime.onInstalled.addListener(async details => {
  if (details.reason === 'install' && (await browser.management.getSelf()).installType === 'normal') {
    browser.tabs.create({ url: browser.runtime.getURL('welcome/welcome.html') });
  }
  const current = browser.runtime.getManifest().version;
  const { lastSeenVersion } = await browser.storage.local.get({ lastSeenVersion: null });
  const remember = versionToRemember(details, current, lastSeenVersion);
  if (remember) await browser.storage.local.set({ lastSeenVersion: remember });
});

// The person's settings (settings.js), kept current as they change them
let settings = { ...SETTINGS_DEFAULTS };
loadSettings().then(saved => { settings = saved; updateBadge(); });
// "Run scripts in pages" became opt-in in 1.15.0. The first run of 1.15.0 or
// later decides once: a profile that already had an instanceId (written by
// every version since several profiles could connect) is an older install and
// keeps scripts on, unless the person had already chosen. A new install keeps
// the default. Not onInstalled: it does not fire for an update applied while
// the add-on was disabled. This get is issued before browserIdentity() can
// write an instanceId, so it sees the profile as it was.
browser.storage.local.get(['allowScripts', 'instanceId', 'scriptsOptInChecked']).then(stored => {
  if (stored.scriptsOptInChecked) return;
  const update = { scriptsOptInChecked: true };
  if (stored.allowScripts === undefined && stored.instanceId) update.allowScripts = true;
  return browser.storage.local.set(update);
});
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    if (key in SETTINGS_DEFAULTS) settings[key] = change.newValue ?? SETTINGS_DEFAULTS[key];
  }
  if ('paused' in changes || 'badgeEnabled' in changes) updateBadge();
  // A paused agent lets go of its tabs, so the person gets the page back
  if (changes.paused && changes.paused.newValue) {
    for (const tabId of [...agentTabs.keys()]) releaseAgentTab(tabId);
    giveAllTabsBack();
  }
  // Without the setting, the server looks for the page's title as it is
  if (changes.agentProfile && !changes.agentProfile.newValue) {
    prefacedWindows.clear();
    browser.windows.getAll().then(windows => {
      for (const { id } of windows) {
        if (!agentWindows.has(id)) browser.windows.update(id, { titlePreface: '' }).catch(() => {});
      }
    }).catch(() => {});
  }
});


// Debug logging configuration - set to true to send extension logs to server
const ENABLE_DEBUG_LOGGING_TO_SERVER = false;

// Enhanced console logging that sends to server when available
if (ENABLE_DEBUG_LOGGING_TO_SERVER) {
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;

  // Buffer to store logs before WebSocket connection is established
  let logBuffer = [];

  function createLogMessage(level, args) {
    return {
      id: `debug_${Date.now()}`,
      type: "debug_log",
      action: "extension.debug",
      data: {
        level: level,
        message: args.map(arg => typeof arg === 'object' ? JSON.stringify(arg) : String(arg)).join(' '),
        timestamp: new Date().toISOString()
      }
    };
  }

  function sendLogMessage(logMessage) {
    if (websocket && websocket.readyState === WebSocket.OPEN) {
      try {
        websocket.send(JSON.stringify(logMessage));
        return true;
      } catch (e) {
        // Ignore errors sending debug logs
      }
    }
    return false;
  }

  function flushLogBuffer() {
    if (logBuffer.length > 0 && websocket && websocket.readyState === WebSocket.OPEN) {
      const bufferedLogs = [...logBuffer];
      logBuffer = [];
      bufferedLogs.forEach(logMessage => {
        sendLogMessage(logMessage);
      });
    }
  }

  function enhancedLog(...args) {
    // Always log to console
    originalConsoleLog(...args);

    const logMessage = createLogMessage("log", args);

    // Try to send immediately, otherwise buffer it
    if (!sendLogMessage(logMessage)) {
      logBuffer.push(logMessage);
      // Keep buffer size reasonable
      if (logBuffer.length > 100) {
        logBuffer = logBuffer.slice(-50);
      }
    }
  }

  function enhancedError(...args) {
    // Always log to console
    originalConsoleError(...args);

    const logMessage = createLogMessage("error", args);

    // Try to send immediately, otherwise buffer it
    if (!sendLogMessage(logMessage)) {
      logBuffer.push(logMessage);
      // Keep buffer size reasonable
      if (logBuffer.length > 100) {
        logBuffer = logBuffer.slice(-50);
      }
    }
  }

  // Replace console methods with enhanced versions
  console.log = enhancedLog;
  console.error = enhancedError;

  // Export flush function to be called when WebSocket connects
  window.flushDebugLogBuffer = flushLogBuffer;
}

// Default configuration - will be loaded from storage
let CONFIG = {
  hostname: 'localhost',
  port: 8765,
  retryInterval: 5000, // milliseconds (5 seconds default)
  maxRetries: -1, // -1 for infinite retries, or set a number
  pingTimeout: 5000 // ping timeout in milliseconds
};

let retryAttempts = 0;
// After this many attempts at retryInterval, retries slow to SLOW_RETRY_INTERVAL
// rather than stopping. Under --stdio the server is down whenever the MCP client
// is closed, and an extension that gave up would stay disconnected after the
// client came back. One localhost connection attempt every 30s costs nothing.
const FAST_RETRIES = 50;
const SLOW_RETRY_INTERVAL = 30000;
// The console gets a line when the connection comes up or drops, not one per
// failed attempt: with the server down, every attempt used to log four lines,
// and the add-on's console showed nothing else.
let loggedDown = false;

// Who this browser is, sent to the server on every connection so it can tell
// several Firefox profiles apart. Kept in storage.local, never storage.sync:
// Firefox Sync would copy a synced id or name to every profile on the account.
async function browserIdentity() {
  const stored = await browser.storage.local.get({ instanceId: '', browserName: '', realInput: true, realInputPort: 0, agentProfile: false });
  let instanceId = stored.instanceId;
  if (!instanceId) {
    instanceId = crypto.randomUUID();
    await browser.storage.local.set({ instanceId });
  }
  return { instance_id: instanceId, name: stored.browserName, version: browser.runtime.getManifest().version,
    real_input: Boolean(stored.realInput), real_input_port: Number(stored.realInputPort) || 0,
    agent_profile: Boolean(stored.agentProfile), display_scale: window.devicePixelRatio };
}

async function sendHello(socket) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  // Set before the first await, so a request that arrives while the token is
  // being looked up is refused rather than answered unpaired
  pairing.set(socket, { nonce: '', paired: false, problem: 'looking for the pairing token' });
  startPairingDecision(socket);
  // A newer hello (the token changed meanwhile) may finish first; only the
  // newest one decides the pairing
  const run = (helloRuns.get(socket) || 0) + 1;
  helloRuns.set(socket, run);
  const [data, { token, failure }] = await Promise.all([browserIdentity(), findPairingToken()]);
  if (helloRuns.get(socket) !== run) return;
  if (token) {
    data.client_nonce = hexBytes(crypto.getRandomValues(new Uint8Array(16)));
    const state = { nonce: data.client_nonce, token, paired: false,
      problem: 'waiting for the server to prove the pairing token (a server older than 1.12 cannot; update it)' };
    pairing.set(socket, state);
    // A server older than 1.12 never acks; stop holding requests for it
    setTimeout(() => { if (pairing.get(socket) === state) endPairingDecision(socket); }, HELLO_ACK_LIMIT_MS);
  } else if (failure) {
    // The host is installed but did not answer: this computer has a token we
    // could not read, so refuse every request and look again
    pairing.set(socket, { nonce: '', paired: false,
      problem: `could not read the pairing token from this computer (${failure}); trying again` });
    endPairingDecision(socket);
    setTimeout(() => { if (helloRuns.get(socket) === run) sendHello(socket).catch(error =>
      console.error('Could not send hello:', error)); }, PAIRING_RETRY_MS);
  } else {
    pairing.delete(socket);
    endPairingDecision(socket);
  }
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({
    id: `hello_${Date.now()}`,
    type: 'hello',
    action: 'browser.hello',
    data,
    timestamp: new Date().toISOString()
  }));
}

// The token typed into the options wins; otherwise the server's own file,
// which the server lets Firefox read through native messaging (native_host.py).
// With neither, this browser stays unpaired, as it was before pairing existed.
const NATIVE_HOST = 'dev.dorzairi.foxmcp';
// A cold start (cmd.exe, Python, an antivirus scan) can take seconds; one that
// never answers must not leave the browser looking for a token forever
const NATIVE_HOST_LIMIT_MS = 10000;
const PAIRING_RETRY_MS = 10000;
const HELLO_ACK_LIMIT_MS = 2000;
// How long a request that arrives mid-handshake waits for the pairing to be
// decided before it is refused. Servers send requests as soon as the socket
// opens, before the hello has even gone out.
const PAIRING_DECISION_LIMIT_MS = NATIVE_HOST_LIMIT_MS + HELLO_ACK_LIMIT_MS;
const helloRuns = new WeakMap(); // socket -> number of hellos started
let nativeLookup = null; // the sendNativeMessage promise still waiting, if any

// { token, source } with source 'typed', 'computer' or 'none'; or, when the
// host is installed but failed, { token: '', source: 'failed', failure }
async function findPairingToken() {
  // From storage, not settings, which may not have loaded on the first hello
  const typed = (await browser.storage.local.get({ pairingToken: '' })).pairingToken.trim();
  if (typed) return { token: typed, source: 'typed' };
  // Firefox keeps a host process alive until it answers, so a hung host must
  // not get a second one: every hello and retry shares the request in flight
  nativeLookup ??= browser.runtime.sendNativeMessage(NATIVE_HOST, { get: 'pairing-token' })
    .finally(() => { nativeLookup = null; });
  try {
    const reply = await Promise.race([
      nativeLookup,
      new Promise((resolve, reject) => setTimeout(reject, NATIVE_HOST_LIMIT_MS, new Error('no answer'))),
    ]);
    const token = typeof reply?.pairing_token === 'string' ? reply.pairing_token.trim() : '';
    if (token) return { token, source: 'computer' };
    return { token: '', source: 'failed', failure: reply?.error || 'no token in the answer' };
  } catch (error) {
    const message = String(error?.message || error);
    // Firefox's wording when no server has registered the host on this computer
    if (/no such native application/i.test(message)) return { token: '', source: 'none' };
    return { token: '', source: 'failed', failure: message };
  }
}

// socket -> { done, end }: settles once the hello has decided between paired,
// refused and unpaired, so requests that arrive meanwhile wait for the answer
const pairingDecisions = new WeakMap();

function startPairingDecision(socket) {
  pairingDecisions.get(socket)?.end(); // waiters re-check against the new one
  let end;
  const done = new Promise(resolve => { end = resolve; });
  pairingDecisions.set(socket, { done, end });
}

function endPairingDecision(socket) {
  pairingDecisions.get(socket)?.end();
  pairingDecisions.delete(socket);
}

async function awaitPairingDecision(socket) {
  const deadline = Date.now() + PAIRING_DECISION_LIMIT_MS;
  let decision;
  while ((decision = pairingDecisions.get(socket)) && Date.now() < deadline) {
    await Promise.race([decision.done,
      new Promise(resolve => setTimeout(resolve, deadline - Date.now()))]);
  }
}

// Pairing: with a token, typed or read from this computer, this browser
// answers only a server that proves it holds the same token (pairing_proof in
// server.py), so another local program listening on the port first gets nothing.
const pairing = new WeakMap(); // socket -> { nonce, paired, problem }

const hexBytes = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

async function pairingProof(token, role, nonce) {
  const encode = text => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey('raw', encode(token),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hexBytes(await crypto.subtle.sign('HMAC', key, encode(`${role}|${nonce}`)));
}

async function handleHelloAck(socket, data) {
  const state = pairing.get(socket);
  if (!state || !state.token) return;
  // Servers from this version on echo the nonce, so an ack for an older hello
  // (the token changed since) cannot be judged against the newer one
  if ('client_nonce' in data && data.client_nonce !== state.nonce) return;
  if (!data.proof) {
    state.problem = 'the server has no pairing token; update the MCP Bridge server';
  } else if (data.proof !== await pairingProof(state.token, 'server', state.nonce)) {
    state.problem = 'the server proved a different pairing token';
  } else {
    Object.assign(state, { paired: true, problem: '' });
    socket.send(JSON.stringify({ id: `auth_${Date.now()}`, type: 'auth', action: 'browser.auth',
      data: { proof: await pairingProof(state.token, 'client', data.server_nonce) }, timestamp: new Date().toISOString() }));
  }
  // An ack for an older hello (the token changed since) decides nothing
  if (pairing.get(socket) === state) endPairingDecision(socket);
}

browser.storage.onChanged.addListener((changes, area) => {
  // Every server this browser is connected to learns its new name or
  // real-input port, and pairs again with a new token
  if (area === 'local' && (changes.browserName || changes.agentProfile || changes.realInput || changes.realInputPort || changes.pairingToken)) {
    sendHello(websocket);
    for (const socket of extraSockets.values()) sendHello(socket);
  }
});

function connectToMCPServer() {
  try {
    // IMPORTANT: Only one WebSocket connection is allowed at a time
    // Disconnect any existing connection first to prevent multiple connections
    if (websocket && websocket.readyState !== WebSocket.CLOSED) {
      console.log('🔌 Disconnecting existing connection before creating new one');
      disconnect();
    }

    // Compute WebSocket URL dynamically using current config
    const WS_URL = `ws://${CONFIG.hostname}:${CONFIG.port}`;
    console.debug(`Connecting to ${WS_URL} (attempt ${retryAttempts + 1})`);

    const socket = new WebSocket(WS_URL);
    websocket = socket;
    let opened = false;

    socket.onopen = () => {
      opened = true;
      loggedDown = false;
      console.log(`Connected to the MCP server on port ${CONFIG.port}`);
      isConnected = true;
      updateBadge();
      retryAttempts = 0; // Reset retry counter on successful connection
      connectionRetryAttempts = 0; // Reset connection retry counter
      sendHello(socket).catch(error => console.error('Could not send hello:', error));

      // Flush any buffered debug logs
      if (typeof window.flushDebugLogBuffer === 'function') {
        setTimeout(() => {
          window.flushDebugLogBuffer();
        }, 100);
      }
    };

    socket.onmessage = async (event) => {
      await handleMessage(JSON.parse(event.data), socket);
    };

    socket.onclose = (event) => {
      agentWindowOf.delete(socket);
      // Reconnect only if this socket is still the live one.
      //
      // close() fires this handler for a deliberate disconnect as well, and
      // every deliberate disconnect is already followed by a new connection.
      // Without the guard, that close schedules a reconnect whose timer then
      // closes the healthy socket it finds and opens another, whose close
      // schedules the next: a connect/close cycle every retryInterval that no
      // retry cap stops, since retryAttempts resets on each successful open.
      if (websocket !== socket) {
        return;
      }

      if (opened) {
        console.log(`Lost the MCP server on port ${CONFIG.port} (close code ${event.code}); reconnecting`);
      } else if (!loggedDown) {
        console.log(`No MCP server on port ${CONFIG.port} yet; retrying quietly until one starts`);
      }
      loggedDown = true;
      isConnected = false;
      updateBadge();
      clearAllMonitors('the connection to the server dropped');
      giveTabsBackOf(socket);
      releaseAgentTabsOf(socket);
      scheduleReconnect();
    };

    // The error event carries nothing readable, and onclose follows it
    socket.onerror = () => {};
  } catch (error) {
    console.error('Failed to connect to MCP server:', error);
    scheduleReconnect();
  }
}

// More servers, one per MCP client: under --stdio every client launches its own,
// and a server that finds the configured port taken moves to one of the next
// ports (EXTRA_SERVER_PORTS in server.py; how many are scanned is a setting). Each gets a connection of its own here, so
// every Claude session can use the browser at the same time. Replies go back on
// the connection the request came in on (replySockets).
//
// Firefox opens only one WebSocket to a host at a time, and on Windows a probe
// of a localhost port nobody listens on takes seconds to fail. So the scan runs
// only while the main connection is up, and probes one port at a time; probing
// all of them at once queued the main connection behind them and it never got
// through.
const EXTRA_SERVER_SCAN_MS = 15000;
// A connection to one of them dropping is most often its session restarting
// the server (/mcp), so for a minute after that its port alone is tried every
// 3 s. With the full scan every 15 s, and each empty port taking seconds to
// fail, browsers took up to 30 s to come back to a restarted server.
const EXTRA_SERVER_RESCAN_MS = 3000;
const EXTRA_SERVER_RESCAN_FOR_MS = 60000;
const EXTRA_SERVER_HELD_MS = 10000;
const extraSockets = new Map(); // port -> socket
const extraServersLost = new Map(); // port -> when its open connection first dropped
const scansRunning = new Set(); // 'ports', 'listed'
let lastExtraScan = 0;

function connectExtraServer(port) {
  return new Promise(settled => {
    let socket;
    try {
      socket = new WebSocket(`ws://${CONFIG.hostname}:${port}`);
    } catch (error) {
      settled();
      return;
    }
    extraSockets.set(port, socket);
    let opened = false;
    let openedAt = 0;
    socket.onopen = () => {
      opened = true;
      openedAt = Date.now();
      console.log(`Connected to an additional MCP server on port ${port}`);
      updateBadge();
      sendHello(socket).catch(error => console.error('Could not send hello:', error));
      settled();
    };
    socket.onmessage = async (event) => handleMessage(JSON.parse(event.data), socket);
    socket.onclose = (event) => {
      if (opened) {
        // The first drop starts the minute: a server that accepts and drops
        // again would otherwise keep it going, probed every 3 s for good. One
        // that held for a while before dropping is a new restart, with its own.
        const held = Date.now() - openedAt > EXTRA_SERVER_HELD_MS;
        if (held || !extraServersLost.has(port)) extraServersLost.set(port, Date.now());
        console.log(`Lost the additional MCP server on port ${port} (close code ${event.code})`);
      }
      if (extraSockets.get(port) === socket) extraSockets.delete(port);
      // Gone from the registry, or restarted on another port. Not for one that
      // never opened: a stale entry is tried again at the next list, not every tick
      if (opened && listedPorts.includes(port)) lastServerList = 0;
      updateBadge();
      giveTabsBackOf(socket);
      agentWindowOf.delete(socket);
      releaseAgentTabsOf(socket);
      settled();
    };
    socket.onerror = () => { /* nothing listening there; the next scan tries again */ };
  });
}

// Servers started without --port list themselves in a registry on this
// computer, which the native host reads (live_servers in native_host.py), so
// they can be on any port and there is no limit on how many. The list is read
// every SERVER_LIST_MS and again when a listed server drops or refuses. A host
// older than 1.17 answers with an error, and only the ports above are tried.
const SERVER_LIST_MS = 5000;
const REGISTRY_PROFILE_PORT = 8765;
let listedPorts = [];
let lastServerList = 0;
let serverListLookup = null; // the sendNativeMessage promise still waiting, if any

async function refreshServerList() {
  lastServerList = Date.now();
  // A hung host must not get a second process (see findPairingToken)
  serverListLookup ??= browser.runtime.sendNativeMessage(NATIVE_HOST, { get: 'servers' })
    .finally(() => { serverListLookup = null; });
  try {
    const reply = await Promise.race([
      serverListLookup,
      new Promise((resolve, reject) => setTimeout(reject, NATIVE_HOST_LIMIT_MS, new Error('no answer'))),
    ]);
    listedPorts = (Array.isArray(reply?.servers) ? reply.servers : [])
      .map(server => Number(server?.port))
      .filter(port => Number.isInteger(port) && port > 0 && port < 65536 && port !== CONFIG.port);
  } catch (error) {
    listedPorts = [];
  }
  return listedPorts;
}

async function connectListedServers() {
  // A profile set to its own port (a fixed server for one profile, such as a
  // launchd service) keeps to that port and the ones after it, as before: the
  // registry lists every Claude session's server, and those sessions should
  // not find a profile kept apart from them
  if (CONFIG.port !== REGISTRY_PROFILE_PORT) {
    lastServerList = Date.now();
    return;
  }
  const ports = await refreshServerList();
  if (ports.length) scanExtraServers(ports, { listed: true });
}

// A scan of the ports above and one of listed servers run apart, so a slow
// probe of an empty port does not hold up servers known to be running
async function scanExtraServers(ports, { listed = false } = {}) {
  const kind = listed ? 'listed' : 'ports';
  if (scansRunning.has(kind)) return;
  scansRunning.add(kind);
  try {
    for (const port of ports) {
      // Listed servers are running, so trying them is quick and needs no
      // main connection to go first
      if (!listed && (!websocket || websocket.readyState !== WebSocket.OPEN)) return;
      const existing = extraSockets.get(port);
      if (!existing || existing.readyState === WebSocket.CLOSED) await connectExtraServer(port);
    }
  } finally {
    scansRunning.delete(kind);
  }
}

setInterval(() => {
  const now = Date.now();
  if (now - lastServerList >= SERVER_LIST_MS && !serverListLookup) {
    connectListedServers().catch(error => console.error('Could not read the server list:', error));
  }
  if (now - lastExtraScan >= EXTRA_SERVER_SCAN_MS && !scansRunning.has('ports')) {
    lastExtraScan = now;
    scanExtraServers(Array.from({ length: settings.extraServerPorts }, (_, i) => CONFIG.port + 1 + i));
    return;
  }
  for (const [port, lostAt] of extraServersLost) {
    if (now - lostAt >= EXTRA_SERVER_RESCAN_FOR_MS) extraServersLost.delete(port);
  }
  // The settings may have changed since the drop
  if (extraServersLost.size) scanExtraServers([...extraServersLost.keys()].filter(port => port > CONFIG.port && port <= CONFIG.port + settings.extraServerPorts));
}, EXTRA_SERVER_RESCAN_MS);

function scheduleReconnect() {
  retryAttempts++;

  // Check configured max retries
  if (CONFIG.maxRetries > 0 && retryAttempts > CONFIG.maxRetries) {
    console.error(`Configured max retry attempts (${CONFIG.maxRetries}) exceeded. Stopping reconnection attempts.`);
    return;
  }

  const delay = retryAttempts > FAST_RETRIES
    ? Math.max(CONFIG.retryInterval, SLOW_RETRY_INTERVAL)
    : CONFIG.retryInterval;
  console.debug(`Scheduling reconnection attempt ${retryAttempts} in ${delay}ms`);
  setTimeout(connectToMCPServer, delay);
}

// Function to update configuration (can be called from popup or other scripts)
function updateConfig(newConfig) {
  Object.assign(CONFIG, newConfig);
  console.log('Configuration updated:', CONFIG);
  console.log('New WebSocket URL will be:', `ws://${CONFIG.hostname}:${CONFIG.port}`);

  // Save to storage for persistence. Hostname and port are per profile, so
  // two profiles on one Firefox account can use different servers.
  browser.storage.local.set({ hostname: CONFIG.hostname, port: CONFIG.port });
  browser.storage.sync.set({
    retryInterval: CONFIG.retryInterval,
    maxRetries: CONFIG.maxRetries,
    pingTimeout: CONFIG.pingTimeout
  });

  // Reconnect with new settings if currently connected
  if (isConnected || websocket) {
    console.log('Reconnecting with new configuration...');
    disconnect();
    connectToMCPServer();
  }
}

// Load configuration from storage on startup
async function loadConfig() {
  console.log('📥 Loading configuration from storage...');

  // Load from storage - browser.storage.sync.get() always succeeds
  const result = await browser.storage.sync.get({
    hostname: 'localhost',
    port: 8765,
    retryInterval: 5000,
    maxRetries: -1,
    pingTimeout: 5000,
    // Test configuration overrides (set by test framework)
    testPort: null,
    testHostname: null
  });

  // Check if we're in a test environment waiting for configuration
  const isTestEnvironment = result.testPort !== null || result.testHostname !== null;
  const hasValidTestConfig = result.testPort && result.testPort !== 8765;

  // In test environment, wait longer for configuration to be ready
  if (isTestEnvironment && !hasValidTestConfig) {
    console.log('🧪 Test environment detected but no valid test config yet');
    console.log('📋 Will retry in test environment...');
    throw new Error('Test environment detected but configuration not ready');
  }

  // Per-profile hostname and port (storage.local) win over the synced ones
  // older versions saved; test overrides win over both.
  const local = await browser.storage.local.get({ hostname: null, port: null });
  CONFIG.hostname = result.testHostname || local.hostname || result.hostname;
  CONFIG.port = result.testPort || local.port || result.port;
  CONFIG.retryInterval = result.retryInterval;
  CONFIG.maxRetries = result.maxRetries;
  CONFIG.pingTimeout = result.pingTimeout;

  console.log('📋 Configuration loaded:', CONFIG);
  console.log('🌐 WebSocket URL will be:', `ws://${CONFIG.hostname}:${CONFIG.port}`);

  if (result.testPort || result.testHostname) {
    // Test profiles are new installs, where scripts start off
    const { allowScripts } = await browser.storage.local.get('allowScripts');
    if (allowScripts === undefined) await browser.storage.local.set({ allowScripts: true });
    console.log('🧪 Test overrides active:', {
      testPort: result.testPort,
      testHostname: result.testHostname
    });
  }
}

// Disconnect function
function disconnect() {
  if (websocket) {
    websocket.close();
    websocket = null;
  }
  isConnected = false;
  clearAllMonitors('the connection to the server was closed');
}

// The connection each request came in on, so its reply goes back there. Several
// servers can be connected at once (one per MCP client, see scanExtraServers).
const replySockets = new Map(); // request id -> socket
// The agent call behind each request, for handlers that learn the tab late (tabs.create)
const agentCalls = new Map(); // request id -> { tool, status }
// The action behind each request, so an error report can name it (sendError)
const requestActions = new Map(); // request id -> action

async function handleMessage(message, socket = websocket) {
  const { id, type, action, data } = message;

  if (type === 'hello_ack') {
    await handleHelloAck(socket, data || {});
    return;
  }
  if (type !== 'request') return;
  replySockets.set(id, socket);

  // Handle ping-pong for connection testing
  if (action === 'ping') {
    sendResponse(id, 'ping', { message: 'pong', timestamp: new Date().toISOString() });
    return;
  }

  await awaitPairingDecision(socket);
  // A browser with no token anywhere answers unpaired, as before pairing
  const state = pairing.get(socket);
  const unpaired = state ? !state.paired : Boolean(settings.pairingToken);
  if (unpaired) {
    sendError(id, 'NOT_PAIRED', `This Firefox is not paired: ${pairing.get(socket)?.problem || 'no hello yet'}.`);
    return;
  }

  const refusal = await refusalFor(action, data || {});
  if (refusal) {
    sendError(id, 'NOT_ALLOWED', refusal);
    return;
  }

  const activity = AGENT_ACTIVITY[action];
  const agentTab = activity && data && data.tabId != null ? data.tabId : null;
  const agentStatus = message.agent && message.agent.status;
  if (activity) agentCalls.set(id, { status: agentStatus, socket });
  if (agentTab != null) {
    await markAgentActive(agentTab, { state: activity[0], label: activity[1], agentStatus, socket });
  }

  requestActions.set(id, action);
  try {
    await routeAction(id, action, data);
  } finally {
    requestActions.delete(id);
    agentCalls.delete(id);
    // Navigation keeps "waiting" until the page has loaded (see tabs.onUpdated)
    if (agentTab != null && agentTabs.has(agentTab) && activity[0] !== 'waiting') {
      markAgentActive(agentTab, { state: 'thinking' });
    }
  }
}

// Why the person's settings rule an action out, or null when it may go ahead
const PERMISSION_OF = Object.fromEntries(Object.entries(ACTION_PERMISSIONS)
  .flatMap(([permission, actions]) => actions.map(action => [action, permission])));

async function refusalFor(action, data) {
  const permission = PERMISSION_OF[action];
  if (!permission) return null;
  if (settings.paused) {
    return 'The person using this Firefox has paused the agent. They can resume it from the MCP Bridge button in the toolbar.';
  }
  if (!settings[permission]) {
    return `"${PERMISSION_NAMES[permission]}" is turned off in this browser's MCP Bridge settings. The person can turn it on in the add-on's options (about:addons).`;
  }
  if (action === 'windows.create' && data.incognito && !settings.allowPrivate) {
    return 'The agent is not allowed in private windows (MCP Bridge settings).';
  }
  const urls = [];
  if (data.url) urls.push({ url: data.url });
  let tabId = data.tabId;
  if (action === 'tabs.captureVisibleTab' && tabId == null) {
    const [active] = await browser.tabs.query({ active: true, ...(data.windowId ? { windowId: data.windowId } : { currentWindow: true }) });
    tabId = active && active.id;
  }
  if (tabId != null) {
    const tab = await browser.tabs.get(Number(tabId)).catch(() => null);
    if (tab) urls.push({ url: tab.url, incognito: tab.incognito });
  }
  for (const { url, incognito } of urls) {
    if (incognito && !settings.allowPrivate) {
      return 'This tab is in a private window, and the agent is not allowed in private windows (MCP Bridge settings).';
    }
    let host = '';
    try { host = new URL(url).hostname; } catch (error) { continue; }
    if (isBlockedHost(host, settings.blockedSites)) {
      return `${host} is on this browser's blocked sites list (MCP Bridge settings).`;
    }
  }
  return null;
}

async function routeAction(id, action, data) {
  // Route actions to appropriate handlers (all are now async)
  switch (action.split('.')[0]) {
    case 'history':
      await handleHistoryAction(id, action, data);
      break;
    case 'tabs':
      await handleTabsAction(id, action, data);
      break;
    case 'tabGroups':
      await handleTabGroupsAction(id, action, data);
      break;
    case 'content':
      await handleContentAction(id, action, data);
      break;
    case 'navigation':
      await handleNavigationAction(id, action, data);
      break;
    case 'windows':
      await handleWindowsAction(id, action, data);
      break;
    case 'bookmarks':
      await handleBookmarksAction(id, action, data);
      break;
    case 'requests':
      await handleRequestsAction(id, action, data);
      break;
    case 'downloads':
      await handleDownloadsAction(id, action, data);
      break;
    case 'test':
      await handleTestAction(id, action, data);
      break;
    default:
      sendError(id, 'UNKNOWN_ACTION', `Unknown action: ${action}`);
  }
}

// The socket a reply to this request goes out on, if it is still open
function replySocket(id) {
  const socket = replySockets.get(id) || websocket;
  replySockets.delete(id);
  return socket && socket.readyState === WebSocket.OPEN ? socket : null;
}

function sendResponse(id, action, data) {
  const socket = replySocket(id);
  if (!socket) return;

  const message = {
    id,
    type: 'response',
    action,
    data,
    timestamp: new Date().toISOString()
  };

  socket.send(JSON.stringify(message));
}

function sendError(id, code, message, details = {}) {
  reportActionError(code, requestActions.get(id), message);
  const socket = replySocket(id);
  if (!socket) return;

  const errorMessage = {
    id,
    type: 'error',
    action: '',
    data: {
      code,
      message,
      details
    },
    timestamp: new Date().toISOString()
  };

  socket.send(JSON.stringify(errorMessage));
}

// The toolbar button says how things stand without opening the popup: "off"
// when no server is connected, otherwise how many tabs an agent is working in.
function updateBadge() {
  const extra = [...extraSockets.values()].filter(socket => socket.readyState === WebSocket.OPEN).length;
  const servers = (isConnected ? 1 : 0) + extra;
  if (!settings.badgeEnabled) {
    browser.browserAction.setBadgeText({ text: '' });
  } else if (settings.paused) {
    browser.browserAction.setBadgeText({ text: 'stop' });
    browser.browserAction.setBadgeBackgroundColor({ color: '#c50042' });
    browser.browserAction.setTitle({ title: 'MCP Bridge for Firefox: agent paused' });
    return;
  }
  if (!servers) {
    if (settings.badgeEnabled) browser.browserAction.setBadgeText({ text: 'off' });
    browser.browserAction.setBadgeBackgroundColor({ color: '#8f8f9d' });
    browser.browserAction.setTitle({ title: 'MCP Bridge for Firefox: not connected' });
    return;
  }
  if (settings.badgeEnabled) browser.browserAction.setBadgeText({ text: agentTabs.size ? String(agentTabs.size) : '' });
  browser.browserAction.setBadgeBackgroundColor({ color: '#d97757' });
  browser.browserAction.setTitle({ title: `MCP Bridge for Firefox: ${servers} session${servers > 1 ? 's' : ''}` +
    (agentTabs.size ? `, agent working in ${agentTabs.size} tab${agentTabs.size > 1 ? 's' : ''}` : '') });
}

// What the popup shows: the servers this browser is connected to and the
// tabs an agent is working in
async function connectionDetails() {
  const browserName = (await browser.storage.local.get({ browserName: '' })).browserName;
  const tabs = await Promise.all([...agentTabs].map(([tabId, entry]) =>
    browser.tabs.get(tabId)
      .then(tab => ({ tabId, title: tab.title || tab.url, label: entry.label, state: entry.state }))
      .catch(() => null)));
  return {
    connected: isConnected,
    retryAttempts,
    config: CONFIG,
    browserName,
    extraPorts: [...extraSockets].filter(([, socket]) => socket.readyState === WebSocket.OPEN).map(([port]) => port),
    agentTabs: tabs.filter(Boolean),
  };
}

// Handle popup requests for connection status
browser.runtime.onMessage.addListener((request, sender, sendResponse) => {

  if (request.action === 'pause') {
    setTimeout(() => sendResponse({}), request.ms);
    return true;
  }

  // A page's content script asks as soon as it starts, which is seconds earlier
  // than the tab's load completing (that waits for the favicon and the rest)
  if (request.action === 'isAgentTab') {
    const entry = sender.tab && agentTabs.get(sender.tab.id);
    sendResponse(entry ? { active: true, state: entry.state, label: entry.label } : { active: false });
    return true;
  }

  if (request.action === 'getConnectionStatus') {
    connectionDetails().then(sendResponse);
    return true;
  }

  // For the options page: where the token would come from now, never the token
  if (request.action === 'getPairingSource') {
    findPairingToken().then(({ source }) => sendResponse(source));
    return true;
  }

  if (request.action === 'releaseAgentTab') {
    sendResponse({ released: releaseAgentTab(request.tabId) });
    return true;
  }

  // Handle options page configuration updates
  if (request.type === 'configUpdated') {
    updateConfig(request.config);
    sendResponse({ success: true });
    return true;
  }

  // Handle advanced configuration updates
  if (request.type === 'advancedConfigUpdated') {
    updateConfig(request.config);
    sendResponse({ success: true });
    return true;
  }


  // Handle connection status request from options page
  if (request.type === 'getConnectionStatus') {
    sendResponse({ connected: isConnected });
    return true;
  }


  if (request.action === 'updateConfig') {
    updateConfig(request.config);
    sendResponse({ success: true, config: CONFIG });
    return true;
  }

  if (request.action === 'forceReconnect') {
    if (websocket) {
      websocket.close();
    }
    retryAttempts = 0;
    connectToMCPServer();
    sendResponse({ success: true });
    return true;
  }
});


// Download handlers. Private-window downloads never leave the add-on, whatever
// allowPrivate says: their paths would tell what was done in that window.
function downloadSummary(item) {
  return {
    id: item.id,
    filename: item.filename,
    url: item.url,
    state: item.state,
    bytes: item.bytesReceived,
    totalBytes: item.totalBytes,
    startTime: item.startTime,
    error: item.error || null,
    // A paused download reads as interrupted, but it can still be resumed
    paused: !!item.paused,
    exists: item.exists,
  };
}

async function handleDownloadsAction(id, action, data) {
  try {
    switch (action) {
      case 'downloads.list': {
        const items = await browser.downloads.search({ orderBy: ['-startTime'] });
        const limit = Math.min(Math.max(Number(data.limit) || 10, 1), 100);
        sendResponse(id, action, {
          downloads: items.filter(item => !item.incognito).slice(0, limit).map(downloadSummary),
        });
        break;
      }

      // One look for a wait: the download with downloadId, or else the newest one
      // that started in the last sinceMs, is not in skipKeys (already handed to
      // an earlier wait, as "id@startTime": Firefox numbers downloads from 1 again
      // after a restart) and, given urlContains, has it in its URL. followId is the
      // one the wait found before, looked up by id so it cannot drop out of the
      // window. The server repeats this until the download ends.
      case 'downloads.check': {
        const byId = async downloadId => {
          const [found] = await browser.downloads.search({ id: Number(downloadId) });
          return found && !found.incognito ? found : null;
        };
        let item = null;
        if (data.downloadId != null) {
          item = await byId(data.downloadId);
        } else {
          const since = Date.now() - Math.max(Number(data.sinceMs) || 0, 0);
          const needle = typeof data.urlContains === 'string' ? data.urlContains : '';
          const skip = new Set(Array.isArray(data.skipKeys) ? data.skipKeys : []);
          const recent = await browser.downloads.search({ orderBy: ['-startTime'], startedAfter: new Date(since).toISOString() });
          item = recent.find(entry => !entry.incognito && !skip.has(`${entry.id}@${entry.startTime}`)
            && (!needle || (entry.url || '').includes(needle))) || null;
        }
        const followed = data.followId != null ? await byId(data.followId) : null;
        sendResponse(id, action, { download: item && downloadSummary(item), followed: followed && downloadSummary(followed) });
        break;
      }

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown downloads action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `Downloads API error: ${error.message}`);
  }
}

// History handlers
async function handleHistoryAction(id, action, data) {
  try {
    switch (action) {
      case 'history.query':
        const historyItems = await browser.history.search({
          text: data.query || '',
          startTime: data.startTime || 0,
          endTime: data.endTime || Date.now(),
          maxResults: data.maxResults || 100
        });
        sendResponse(id, action, { items: historyItems });
        break;

      case 'history.recent':
        const recentItems = await browser.history.search({
          text: '',
          maxResults: data.count || 10
        });
        sendResponse(id, action, { items: recentItems });
        break;

      case 'history.delete_item':
        if (!data.url) {
          sendError(id, 'INVALID_PARAMETER', 'URL is required for history.delete_item');
          return;
        }
        await browser.history.deleteUrl({ url: data.url });
        sendResponse(id, action, { success: true, deletedUrl: data.url });
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown history action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `History API error: ${error.message}`);
  }
}

// Colours Firefox accepts for a tab group.
const TAB_GROUP_COLORS = ['blue', 'cyan', 'grey', 'green', 'orange', 'pink', 'purple', 'red', 'yellow'];

function isBrowserId(value) {
  return Number.isInteger(value) && value >= 0;
}

// The tab group properties a request sets, out of title, color and collapsed
//
// Fields the request leaves out are left out here too, so Firefox keeps the
// group's current value for them. Returns null when a field has the wrong type or
// names a colour Firefox does not offer.
function readGroupProperties(data) {
  const properties = {};
  if (data.title !== undefined) {
    if (typeof data.title !== 'string') return null;
    properties.title = data.title;
  }
  if (data.color !== undefined) {
    if (!TAB_GROUP_COLORS.includes(data.color)) return null;
    properties.color = data.color;
  }
  if (data.collapsed !== undefined) {
    if (typeof data.collapsed !== 'boolean') return null;
    properties.collapsed = data.collapsed;
  }
  return properties;
}

// Tabs handlers
async function handleTabsAction(id, action, data) {
  try {
    switch (action) {
      case 'tabs.list':
        // No windowId means every window, which is what the tool has always claimed to return.
        //
        // The query object must omit the filter entirely rather than pass a falsy one:
        // `{windowId: undefined}` matches nothing. This used to read
        // `currentWindow: data.currentWindow || true`, where the `|| true` made the filter
        // unconditional and left no way to ask for anything but the current window.
        const tabQuery = data.windowId ? { windowId: data.windowId } : {};
        const tabs = await browser.tabs.query(tabQuery);
        // Include all tabs, even about:blank for debugging
        sendResponse(id, action, {
          tabs: tabs.map(tab => ({url: tab.url, id: tab.id, title: tab.title, active: tab.active, windowId: tab.windowId, pinned: tab.pinned, index: tab.index, status: tab.status})),
          debug: {
            totalFound: tabs.length,
            tabUrls: tabs.map(tab => tab.url)
          }
        });
        break;

      case 'tabs.create':
        const createTabOptions = {
          url: data.url,
          active: data.active || false
        };
        
        // Add windowId if provided
        if (data.windowId) {
          createTabOptions.windowId = data.windowId;
        }
        
        // Add pinned status if provided
        if (data.pinned !== undefined) {
          createTabOptions.pinned = data.pinned;
        }
        
        const inAgentWindow = !data.windowId && !settings.followAgent && !settings.agentProfile;
        const newTab = inAgentWindow ? await tabInAgentWindow(createTabOptions, replySockets.get(id)) : await browser.tabs.create(createTabOptions);
        const call = agentCalls.get(id);
        markAgentActive(newTab.id, {
          state: 'waiting', label: AGENT_ACTIVITY['tabs.create'][1],
          agentStatus: call && call.status, socket: call && call.socket
        });
        // After marking it, for the listeners that clear the mark to see it
        const createdTab = inAgentWindow ? await untilAddressChanged(newTab, createTabOptions.url) : newTab;
        sendResponse(id, action, { tab: createdTab, agentWindow: agentWindows.has(createdTab.windowId) });
        break;

      case 'tabs.close':
        await browser.tabs.remove(data.tabId);
        sendResponse(id, action, { success: true });
        break;

      case 'tabs.update':
        const updatedTab = await browser.tabs.update(data.tabId, {
          url: data.url,
          active: data.active
        });
        sendResponse(id, action, { tab: updatedTab });
        break;

      case 'tabs.switch':
        await browser.tabs.update(data.tabId, { active: true });
        // Asked for by name: the person is meant to see it, even in the agent's window
        const switched = await browser.tabs.get(data.tabId);
        if (agentWindows.has(switched.windowId)) await browser.windows.update(switched.windowId, { state: 'normal', focused: true });
        sendResponse(id, action, { success: true });
        break;

      case 'tabs.release':
        sendResponse(id, action, { released: releaseAgentTab(data.tabId) });
        break;

      case 'tabs.group': {
        // Check both APIs before mutating: grouping arrived in 138, styling in 139.
        if (typeof browser.tabs.group !== 'function' ||
            typeof browser.tabGroups?.update !== 'function') {
          sendError(id, 'UNSUPPORTED_API', 'Tab grouping requires Firefox 139+ and the tabGroups permission');
          return;
        }
        const properties = readGroupProperties(data);
        if (!Array.isArray(data.tabIds) || data.tabIds.length === 0 ||
            !data.tabIds.every(isBrowserId) ||
            (data.groupId !== undefined && !isBrowserId(data.groupId)) ||
            properties === null) {
          sendError(id, 'INVALID_PARAMETER', 'Provide non-empty tabIds, an optional non-negative groupId, string title and valid color');
          return;
        }
        const groupOptions = { tabIds: data.tabIds };
        if (data.groupId === undefined) {
          // Without a window, Firefox creates the group in the focused one.
          const firstTab = await browser.tabs.get(data.tabIds[0]);
          groupOptions.createProperties = { windowId: firstTab.windowId };
        } else {
          groupOptions.groupId = data.groupId;
        }
        const groupId = await browser.tabs.group(groupOptions);
        if (Object.keys(properties).length) {
          // The tabs are grouped by now, and nothing undoes that, so a styling
          // failure is reported alongside the group ID rather than as an error.
          try {
            await browser.tabGroups.update(groupId, properties);
          } catch (error) {
            sendResponse(id, action, { groupId, styleError: error.message });
            return;
          }
        }
        sendResponse(id, action, { groupId });
        break;
      }

      case 'tabs.ungroup':
        if (typeof browser.tabs.ungroup !== 'function') {
          sendError(id, 'UNSUPPORTED_API', 'Tab ungrouping requires Firefox 138+');
          return;
        }
        if (!Array.isArray(data.tabIds) || data.tabIds.length === 0 ||
            !data.tabIds.every(isBrowserId)) {
          sendError(id, 'INVALID_PARAMETER', 'Provide a non-empty array of non-negative tabIds');
          return;
        }
        await browser.tabs.ungroup(data.tabIds);
        sendResponse(id, action, { success: true });
        break;

      case 'tabs.move':
        if (data.tabIds === undefined || data.tabIds === null) {
          sendError(id, 'INVALID_PARAMETER', 'tabIds is required for tabs.move');
          return;
        }

        // Report how many tabs actually moved, because a refused move is not an error.
        //
        // browser.tabs.move returns [] instead of throwing when it declines — moving an
        // unpinned tab in front of a pinned one is the common case. Without the counts, a
        // caller cannot tell a silent refusal from a successful move.
        const tabIdsToMove = Array.isArray(data.tabIds) ? data.tabIds : [data.tabIds];
        const moveProperties = { index: data.index === undefined ? -1 : data.index };
        if (data.windowId) {
          moveProperties.windowId = data.windowId;
        }

        const movedResult = await browser.tabs.move(tabIdsToMove, moveProperties);
        const movedTabs = Array.isArray(movedResult) ? movedResult : [movedResult];
        sendResponse(id, action, {
          tabs: movedTabs.map(tab => ({id: tab.id, url: tab.url, title: tab.title, windowId: tab.windowId, index: tab.index, pinned: tab.pinned})),
          requested: tabIdsToMove.length,
          moved: movedTabs.length
        });
        break;

      case 'tabs.captureVisibleTab':
        const windowId = data.windowId || null;
        const options = {
          format: data.format || 'png',
          quality: data.quality || 90
        };

        // A named tab is captured itself, whichever window has focus: the
        // "current window" is wherever the person is working, which once
        // was another app's window and not the page the agent was on
        let wantedTab = null;
        if (data.tabId != null) {
          wantedTab = await browser.tabs.get(Number(data.tabId)).catch(() => null);

          if (!wantedTab && !data.tabIdOptional) {
            sendError(id, 'CAPTURE_ERROR', `No tab with id ${data.tabId}`);
            break;
          }
        }

        // The agent overlay sits on top of the page in the tab being captured;
        // hide it for the capture. Tabs without content.js simply have none.
        const [shownTab] = wantedTab ? [wantedTab] : await browser.tabs.query(
          windowId ? { active: true, windowId } : { active: true, currentWindow: true });
        // What comes back is a blurred thumbnail, which reads as a real capture
        if (shownTab && shownTab.url && shownTab.url.startsWith('moz-extension://') && !shownTab.url.startsWith(browser.runtime.getURL(''))) {
          sendError(id, 'CAPTURE_ERROR', 'Firefox keeps other add-ons\' pages from add-ons, so this tab can\'t be captured');
          break;
        }
        const setOverlay = (visible) => shownTab
          ? browser.tabs.sendMessage(shownTab.id, { action: 'overlayVisibility', data: { visible } })
            .catch(() => {})
          : Promise.resolve();

        try {
          const shownState = await setOverlay(false);
          if (data.scale) options.scale = data.scale;
          const dataUrl = await (wantedTab
            ? browser.tabs.captureTab(wantedTab.id, options)
            : browser.tabs.captureVisibleTab(windowId, options))
            .finally(() => setOverlay(true));
          sendResponse(id, action, {
            dataUrl: dataUrl,
            format: options.format,
            quality: options.quality,
            windowId: shownTab ? shownTab.windowId : windowId,
            tabId: shownTab ? shownTab.id : null,
            title: shownTab ? shownTab.title : '',
            // No content script yet in a tab that was open before the add-on
            pixelRatio: data.scale || shownState?.pixelRatio || (shownTab
              ? (await Promise.race([
                browser.tabs.executeScript(shownTab.id, { code: 'devicePixelRatio', runAt: 'document_start' }).catch(() => []),
                new Promise(resolve => setTimeout(resolve, SCRIPT_PROBE_LIMIT_MS, [])),
              ]))[0] : undefined)
          });
        } catch (captureError) {
          sendError(id, 'CAPTURE_ERROR', `Failed to capture screenshot: ${captureError.message}`);
        }
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown tabs action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `Tabs API error: ${error.message}`);
  }
}

// A script still awaiting something when its page goes away never answers:
// executeScript stays pending, and the tool waited out its 30 s to call a healthy
// page hung. Firefox says "loading" for more than that: a pushState on a page
// still loading, or a load that ends in a download or a 204, leave the document
// and the script where they are, and reporting those would invite a rerun of
// something still running. So a mark set by the script's own run decides: the
// document has gone when the mark has. Two looks, as a look can fail mid-swap.
const SCRIPT_PROBE_MS = 250;
const SCRIPT_PROBE_LIMIT_MS = 1000;
const SCRIPT_GIVE_UP_MS = 60000;
function executeUntilNavigated(tabId, code, strict = '') {
  const mark = `__foxmcpScript${crypto.randomUUID().replace(/-/g, '')}`;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let ended = false;
  let onUpdated, onRemoved, giveUp;
  const gone = new Promise((resolve, reject) => {
    let probing = false;
    const lookForMark = async () => {
      if (probing) return;
      probing = true;
      let seen = false;
      let absent = 0;
      while (!ended) {
        // undefined: no mark, or no answer from a document on its way out. null: still no answer at all
        const [found] = await Promise.race([
          browser.tabs.executeScript(tabId, { code: `window.${mark}`, runAt: 'document_start' }).catch(() => []),
          wait(SCRIPT_PROBE_LIMIT_MS).then(() => [null]),
        ]);
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (!tab) break;
        if (found) {
          seen = true;
          absent = 0;
          if (tab.status === 'complete') break;
        } else if (found === undefined) {
          // Not seen yet: on a page still loading, the script may not have started
          absent = seen || tab.status === 'complete' ? absent + 1 : 0;
          if (absent >= 2) {
            reject(new Error('the page navigated away while it was waiting, so its result is lost. ' +
              'It may have done part of its work'));
            break;
          }
        }
        await wait(SCRIPT_PROBE_MS);
      }
      probing = false;
    };
    onUpdated = (changedId, change) => {
      if (changedId === tabId && change.status === 'loading') lookForMark();
    };
    onRemoved = removedId => {
      if (removedId === tabId) reject(new Error('the tab was closed while it was waiting'));
    };
    // Nothing is left to hear it by then, and this holds two listeners
    giveUp = setTimeout(() => reject(new Error(`it did not finish in ${SCRIPT_GIVE_UP_MS / 1000} s`)), SCRIPT_GIVE_UP_MS);
    browser.tabs.onUpdated.addListener(onUpdated);
    browser.tabs.onRemoved.addListener(onRemoved);
  });
  // void: a script that ends in a declaration has no value, and must not take this one's
  return Promise.race([browser.tabs.executeScript(tabId, { code: `${strict}void (window.${mark} = true);${code}` }), gone])
    .finally(() => {
      ended = true;
      clearTimeout(giveUp);
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.onRemoved.removeListener(onRemoved);
    });
}

// Tab groups handlers
async function handleTabGroupsAction(id, action, data) {
  try {
    switch (action) {
      case 'tabGroups.update': {
        if (typeof browser.tabGroups?.update !== 'function') {
          sendError(id, 'UNSUPPORTED_API', 'tabGroups.update requires Firefox 139+ and the tabGroups permission');
          return;
        }
        const properties = readGroupProperties(data);
        if (!isBrowserId(data.groupId) || properties === null ||
            Object.keys(properties).length === 0) {
          sendError(id, 'INVALID_PARAMETER', 'Provide a non-negative groupId and at least one of title, color or collapsed');
          return;
        }
        const group = await browser.tabGroups.update(data.groupId, properties);
        sendResponse(id, action, { group });
        break;
      }

      case 'tabGroups.query': {
        if (typeof browser.tabGroups?.query !== 'function') {
          sendError(id, 'UNSUPPORTED_API', 'tabGroups.query requires Firefox 139+ and the tabGroups permission');
          return;
        }
        const queryInfo = readGroupProperties(data);
        if ((data.windowId !== undefined && !isBrowserId(data.windowId)) || queryInfo === null) {
          sendError(id, 'INVALID_PARAMETER', 'windowId must be a non-negative integer, title a string, color valid and collapsed a boolean');
          return;
        }
        if (data.windowId !== undefined) queryInfo.windowId = data.windowId;
        const groups = await browser.tabGroups.query(queryInfo);
        // Always include id: callers need it for tabs.group and tabGroups.update.
        sendResponse(id, action, {
          groups: groups.map(group => ({
            id: group.id,
            title: group.title,
            color: group.color,
            collapsed: group.collapsed,
            windowId: group.windowId
          }))
        });
        break;
      }

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown tabGroups action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `Tab groups API error: ${error.message}`);
  }
}

// Helper function to get current tab URL
async function getCurrentTabUrl(tabId) {
  try {
    const tab = await browser.tabs.get(tabId);
    return tab.url;
  } catch (error) {
    return "Unknown URL";
  }
}

// Tabs an agent is working in. The page shows the overlay, the cursor and a
// marker in the tab strip from the agent's first action until the agent says it
// is done (tabs_release), the server that sent the work disconnects, or
// releaseAfterMinutes (a setting) pass with no action in the tab.
//
// Each entry holds what the page shows: a state the cursor animates (reading,
// clicking, typing, waiting, working, thinking) and a first-person label, the
// agent's own status line when it gave one.
const agentTabs = new Map(); // tab id -> { socket, state, label, at }

// What each action looks like on the page when the agent gives no status line
const AGENT_ACTIVITY = {
  'content.get_text': ['reading', 'Reading this page'],
  'content.get_html': ['reading', 'Reading this page'],
  'content.snapshot': ['reading', 'Looking over this page'],
  'content.click': ['clicking', 'Clicking'],
  'content.type': ['typing', 'Typing'],
  'content.press_key': ['typing', 'Pressing a key'],
  'content.execute_script': ['working', 'Working on this page'],
  'content.capture_file_input': ['clicking', 'Opening the file picker'],
  'content.upload_begin': ['waiting', 'Uploading a file'],
  'content.upload_chunk': ['waiting', 'Uploading a file'],
  'content.upload_finish': ['waiting', 'Uploading a file'],
  'content.copy_image': ['reading', 'Copying an image'],
  'content.paste': ['typing', 'Pasting'],
  'content.real_input_prep': ['clicking', 'Clicking'],
  'content.real_pointer_prep': ['clicking', 'Moving the mouse'],
  'content.hover': ['clicking', 'Pointing'],
  'content.scroll': ['scrolling', 'Scrolling'],
  'content.drag': ['clicking', 'Dragging'],
  'content.check_typed': ['typing', 'Typing'],
  'content.real_input_arrived': ['typing', 'Pressing a key'],
  'navigation.go_to_url': ['waiting', 'Opening a page'],
  'navigation.back': ['waiting', 'Going back'],
  'navigation.forward': ['waiting', 'Going forward'],
  'navigation.reload': ['waiting', 'Reloading the page'],
  'tabs.create': ['waiting', 'Opening a new tab'],
  'tabs.switch': ['working', 'Switching to this tab'],
};
const THINKING_LABEL = 'Thinking about the next step';

// A read right after navigating got the page before it, so the navigation tools
// answer once the new page has loaded. A jump within the page never starts
// loading, and a slow page must not hold the tool for long, so both are bounded.
const NAVIGATION_START_MS = 2000;
const NAVIGATION_LOAD_MS = 15000;

async function navigated(tabId, go) {
  let onUpdated, onRequest, onRemoved, timer, startWindow;
  const finished = new Promise(resolve => {
    let loading = false;
    // Begins once the browser took the navigation, which a page's "leave this
    // page?" prompt can hold up
    startWindow = () => {
      if (!loading) timer = setTimeout(() => resolve(true), NAVIGATION_START_MS);
    };
    const started = () => {
      if (loading) return;
      loading = true;
      clearTimeout(timer);
      timer = setTimeout(() => resolve(false), NAVIGATION_LOAD_MS);
    };
    // The tab's status only turns to loading once the response comes in, which
    // for a slow server is after the start window; the request is at once.
    onRequest = started;
    onUpdated = (id, change) => {
      if (id !== tabId) return;
      if (change.status === 'loading') started();
      else if (change.status === 'complete' && loading) resolve(true);
    };
    onRemoved = id => {
      if (id === tabId) resolve(false);
    };
    browser.webRequest.onBeforeRequest.addListener(onRequest, { urls: ['<all_urls>'], types: ['main_frame'], tabId });
    browser.tabs.onUpdated.addListener(onUpdated);
    browser.tabs.onRemoved.addListener(onRemoved);
  });
  try {
    await go();
    startWindow();
    return await finished;
  } finally {
    clearTimeout(timer);
    browser.webRequest.onBeforeRequest.removeListener(onRequest);
    browser.tabs.onUpdated.removeListener(onUpdated);
    browser.tabs.onRemoved.removeListener(onRemoved);
  }
}

// Real input only reaches the tab showing in a window. With "Show me the tab the
// agent works in" off, the agent's own tabs live in a window of their own, where
// showing one takes nothing away from the person. A tab it is told to use in
// their window is shown just for the action, then theirs comes back.
//
// Each server gets a window of its own. In a shared one, two sessions take turns
// showing their tab, and each hides the other's page in the middle of its work.
const agentWindows = new Map();  // window id -> the prefix in its title
const agentWindowOf = new Map();  // server's socket -> its window id
const agentWindowUsedAt = new Map();  // window id -> when a session last worked in it
// A window with no server may only have one that is reconnecting, with its tabs
// still in it. Only after this long is it free for another session.
const AGENT_WINDOW_FREE_AFTER_MS = 5 * 60 * 1000;
const shownInsteadOf = new Map();  // agent tab -> { previous: the person's tab, token: the action, socket: its server }
let agentWindowTurn = Promise.resolve();
const prefacedWindows = new Set();

const AGENT_TAB_ADDRESS_MS = 5000;
const AGENT_TAB_ADDRESS_POLL_MS = 50;

// The title's prefix tells the server, and the person, which window this is, so
// a page's title alone can never match it to one of theirs, to another session's,
// or to one in another profile
async function agentWindowPreface(number = 1) {
  const { instance_id: profile } = await browserIdentity();
  return `[Agent ${profile.slice(0, 4)}${number > 1 ? `.${number}` : ''}] `;
}

// Found again by their titles after a reload of the add-on: tabs of a window it lost
// track of would be looked for by their bare page title. An id wouldn't do, as they
// restart with Firefox. A page's title can't pass for one: the server would then
// look for the prefix twice and find nothing.
let agentWindowsLoaded = null;

function loadAgentWindows() {
  agentWindowsLoaded ||= (async () => {
    if (settings.agentProfile) return;
    const { instance_id: profile } = await browserIdentity();
    const ours = new RegExp(`^\\[Agent ${profile.slice(0, 4)}(\\.\\d+)?\\] `);
    for (const window of await browser.windows.getAll()) {
      const preface = (window.title || '').match(ours);
      if (preface && !agentWindows.has(window.id)) {
        agentWindows.set(window.id, preface[0]);
        agentWindowUsedAt.set(window.id, Date.now());
      }
    }
  })();
  return agentWindowsLoaded;
}

browser.windows.onRemoved.addListener(id => {
  agentWindows.delete(id);
  agentWindowUsedAt.delete(id);
});

// A server gone by now must not hold a window nothing will ever free
function claimAgentWindow(socket, windowId) {
  if (socket.readyState === WebSocket.OPEN) agentWindowOf.set(socket, windowId);
}

// One at a time, or two tabs opening at once would make two windows
function tabInAgentWindow(options, socket) {
  const opened = agentWindowTurn.then(() => openTabInAgentWindow(options, socket));
  agentWindowTurn = opened.catch(() => {});
  return opened;
}

// A tab in a minimised window stays on about:blank until the page answers, and
// until then a script in it has no host permission and tabs_list can't name it
async function untilAddressChanged(tab, url) {
  if (!url || url === 'about:blank') return tab;
  const deadline = Date.now() + AGENT_TAB_ADDRESS_MS;
  while (tab.url === 'about:blank' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, AGENT_TAB_ADDRESS_POLL_MS));
    const now = await browser.tabs.get(tab.id).catch(() => null);
    // Closed, as a download's tab is
    if (!now) return tab;
    tab = now;
  }
  return tab;
}

async function openTabInAgentWindow(options, socket) {
  await loadAgentWindows();
  let windowId = agentWindowOf.get(socket);
  if (!agentWindows.has(windowId)) {
    // Left by a server that has gone, so a restarted session has no new window each time
    const taken = new Set(agentWindowOf.values());
    windowId = [...agentWindows.keys()].find(id => !taken.has(id) &&
      Date.now() - (agentWindowUsedAt.get(id) || 0) >= AGENT_WINDOW_FREE_AFTER_MS);
  }
  if (windowId !== undefined) {
    claimAgentWindow(socket, windowId);
    agentWindowUsedAt.set(windowId, Date.now());
    // Not active: this server may be mid-action in the tab showing there, and the
    // action that needs this one brings it up
    return browser.tabs.create({ ...options, active: false, windowId });
  }
  const prefaces = new Set(agentWindows.values());
  let number = 1;
  while (prefaces.has(await agentWindowPreface(number))) number++;
  const titlePreface = await agentWindowPreface(number);
  // Minimised, because Firefox gives a new window the foreground whatever
  // focused says, and on the person's screen that is what this exists to avoid.
  // The server brings it back behind everything when it needs to aim a click.
  const created = await browser.windows.create({ url: options.url, state: 'minimized', titlePreface });
  agentWindows.set(created.id, titlePreface);
  agentWindowUsedAt.set(created.id, Date.now());
  claimAgentWindow(socket, created.id);
  const [tab] = created.tabs;
  return options.pinned ? browser.tabs.update(tab.id, { pinned: true }) : tab;
}

async function showForRealInput(data, socket) {
  const tab = await browser.tabs.get(data.tabId);
  data.windowId = tab.windowId;
  await loadAgentWindows();
  const ownWindow = agentWindows.has(tab.windowId);
  data.agentWindow = ownWindow;
  data.ownWindow = ownWindow;
  data.windowPreface = agentWindows.get(tab.windowId);
  if (ownWindow) agentWindowUsedAt.set(tab.windowId, Date.now());
  // Working in it says it is taken, which only a new tab said until now, and that
  // is forgotten when the add-on reloads
  if (ownWindow && !agentWindowOf.has(socket) && ![...agentWindowOf.values()].includes(tab.windowId)) {
    claimAgentWindow(socket, tab.windowId);
  }
  // A profile set aside for agents has no agent window, but the same title as a
  // window of the person's in their own Firefox must not pass for this one. The
  // person can still be in it, logging in to a site, so its tabs are not free to show.
  if (settings.agentProfile) {
    data.agentWindow = true;
    data.windowPreface = data.windowPreface || await agentWindowPreface();
    if (!ownWindow && !prefacedWindows.has(tab.windowId)) {
      await browser.windows.update(tab.windowId, { titlePreface: data.windowPreface });
      prefacedWindows.add(tab.windowId);
    }
  }
  let entry = shownInsteadOf.get(data.tabId);
  // Left by an action that never finished. Still showing, it still owes the
  // person their tab; if they have since moved on, it owes nothing.
  if (entry && entry.token !== data.token) {
    entry = tab.active ? { ...entry, token: data.token, socket } : null;
    if (entry) shownInsteadOf.set(data.tabId, entry);
    else shownInsteadOf.delete(data.tabId);
  }
  if (!tab.active && !settings.followAgent && !ownWindow) {
    // The server waits for the person to pause first, and asks again
    if (!data.showNow) {
      data.needsShow = true;
      return;
    }
    const [shown] = await browser.tabs.query({ active: true, windowId: tab.windowId });
    if (shown) {
      // What shows may be another agent's tab left behind: theirs is the one before it
      const left = shownInsteadOf.get(shown.id);
      if (left) shownInsteadOf.delete(shown.id);
      entry = { previous: left ? left.previous : shown.id, token: data.token, socket };
      shownInsteadOf.set(data.tabId, entry);
    }
  }
  // Also on a retry of the same action, which finds the tab already showing
  data.switched = Boolean(entry);
  await browser.tabs.update(data.tabId, { active: true });
}

async function giveTabBack(tabId) {
  const entry = shownInsteadOf.get(tabId);
  if (!entry) return;
  shownInsteadOf.delete(tabId);
  const tab = await browser.tabs.get(tabId);
  // Unless the person has since moved on to another tab themselves
  if (tab.active) await browser.tabs.update(entry.previous, { active: true }).catch(() => {});
}

// When an action can't finish, the person still gets their tab back
function giveAllTabsBack() {
  for (const tabId of [...shownInsteadOf.keys()]) giveTabBack(tabId).catch(() => {});
}

// Only that server's: another may be mid-action in the tab it is showing
function giveTabsBackOf(socket) {
  for (const [tabId, entry] of [...shownInsteadOf]) {
    if (entry.socket === socket) giveTabBack(tabId).catch(() => {});
  }
}

function sendAgentState(tabId) {
  const entry = agentTabs.get(tabId);
  if (!entry) return;
  browser.tabs.sendMessage(tabId, { action: 'agentActive', data: { state: entry.state, label: entry.label } })
    .catch(() => { /* no content script yet; the load listener below covers it */ });
}

// Called before an action runs (state = what it does) and after it finishes
// (state = thinking). A label given by the agent stays across both, since one
// step of its work usually takes several calls.
async function markAgentActive(tabId, { state = 'working', label = null, agentStatus = null, socket = null } = {}) {
  if (tabId == null) return;
  const previous = agentTabs.get(tabId);
  agentTabs.set(tabId, {
    socket: socket || (previous && previous.socket) || null,
    state,
    label: agentStatus || label || (previous && previous.agentStatus) || THINKING_LABEL,
    agentStatus: agentStatus || (state === 'thinking' && previous ? previous.agentStatus : null),
    at: Date.now()
  });
  if (!previous) updateBadge();
  sendAgentState(tabId);
  // "Follow the agent" brings forward whichever tab the agent acts in next
  if (state !== 'thinking') {
    if (settings.followAgent) browser.tabs.update(tabId, { active: true }).catch(() => {});
  }
}

function releaseAgentTab(tabId) {
  if (!agentTabs.delete(tabId)) return false;
  updateBadge();
  browser.tabs.sendMessage(tabId, { action: 'agentRelease' }).catch(() => {});
  return true;
}

function releaseAgentTabsOf(socket) {
  for (const [tabId, entry] of agentTabs) {
    if (entry.socket === socket) releaseAgentTab(tabId);
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [tabId, entry] of agentTabs) {
    if (now - entry.at > settings.releaseAfterMinutes * 60 * 1000) releaseAgentTab(tabId);
  }
}, 30000);

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete' || !agentTabs.has(tabId)) return;
  const entry = agentTabs.get(tabId);
  // A page that finished loading is no longer something to wait for
  if (entry.state === 'waiting') markAgentActive(tabId, { state: 'thinking' });
  else sendAgentState(tabId);
});

browser.tabs.onRemoved.addListener(tabId => {
  if (agentTabs.delete(tabId)) updateBadge();
});

// Helper function to send message with retry logic for content script
// Tabs Firefox restored after a restart, or unloaded to save memory, have no
// page and so no content script: nothing answers until they are loaded. Reload
// such a tab and wait for it, as the person clicking it would. Requests that
// arrive while a tab is loading join that load, so it reloads once.
// Ported from upstream FoxMCP (ThinkerYzu/foxmcp #33).
const DISCARDED_LOAD_MS = 15000;
const discardedTabLoads = new Map();

function loadDiscardedTab(tab) {
  const inProgress = discardedTabLoads.get(tab.id);
  if (inProgress) return inProgress;
  if (!tab.discarded) return Promise.resolve(tab);
  const load = (async () => {
    await browser.tabs.reload(tab.id);
    const deadline = Date.now() + DISCARDED_LOAD_MS;
    while (Date.now() < deadline) {
      const current = await browser.tabs.get(tab.id);
      if (!current.discarded && current.status === 'complete') return current;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    // Still loading (a request on the page that never ends): the content script
    // may well answer already, so let the retries below try it
    return browser.tabs.get(tab.id);
  })().finally(() => discardedTabLoads.delete(tab.id));
  discardedTabLoads.set(tab.id, load);
  return load;
}

async function sendMessageWithRetry(tabId, message, maxRetries = 5, delayMs = 2000) {
  // Loaded once, before the retries: waiting on every attempt could outlast the
  // server's own request timeout, and a load that failed is not worth retrying
  const initial = await browser.tabs.get(tabId).catch(() => null);
  if (initial) await loadDiscardedTab(initial);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Check if tab exists and is accessible
      const tab = await browser.tabs.get(tabId);
      if (!tab) {
        throw new Error('Tab not found');
      }

      // Skip status check for now and try to send message
      // The content script should be available on all URLs except chrome:// pages
      if (tab.url && (tab.url.startsWith('chrome://') || tab.url.startsWith('moz-extension://'))) {
        throw new Error('Firefox keeps its own pages and other add-ons\' pages from add-ons, so this tab can\'t be read or driven');
      }

      const result = await browser.tabs.sendMessage(tabId, message);
      return result;
    } catch (error) {
      // Tabs that finished loading before the extension started (or was
      // reloaded) never got content.js, and no amount of waiting fixes that.
      if (attempt < maxRetries && error.message.includes('Receiving end does not exist')) {
        try {
          // settings.js may already be there, in which case loading it again throws
          await browser.tabs.executeScript(tabId, { file: '/settings.js' }).catch(() => {});
          await browser.tabs.executeScript(tabId, { file: '/content.js' });
          continue;
        } catch (injectError) {
          // Fall through to the retry delay; the tab may still be loading.
        }
      }
      if (attempt === maxRetries) {
        // A page that never finished loading (an unreachable site) has nothing
        // to answer, and needs a different next step from one that loaded
        const now = await browser.tabs.get(tabId).catch(() => null);
        if (now && now.status === 'loading') {
          const untitled = !now.title || now.title === now.url ? ' and has no title yet' : '';
          throw new Error(`Tab ${tabId} did not answer: Firefox is still loading it${untitled}, so the site may be slow or unreachable. navigation_reload or tabs_close clears it`);
        }
        throw new Error(`Content script not available after ${maxRetries} attempts: ${error.message}`);
      }

      // Wait longer before retry
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

// Uploads in progress, by upload ID: one entry per file with its received chunks
const pendingUploads = new Map();

// Content handlers
// Evaluated by the page, whose values reach here only through JSON. Awaited, as
// the page's own promises can't be returned across.
function pageRealmCode(script) {
  const asFunction = `(async () => {\n${script}\n})()`;
  return `(async () => {
    const page = window.wrappedJSObject;
    let value;
    try {
      value = await page.eval(${JSON.stringify(script)});
    } catch (error) {
      if (!/return not in function|await .*is only valid/.test(error.message)) throw error;
      value = await page.eval(${JSON.stringify(asFunction)});
    }
    const json = page.JSON.stringify(value);
    return json === undefined ? undefined : JSON.parse(json);
  })()`;
}

async function handleContentAction(id, action, data) {
  try {
    switch (action) {
      case 'content.get_text':
        const textResult = await sendMessageWithRetry(data.tabId, {
          action: 'extractText'
        });
        sendResponse(id, action, { text: textResult.text });
        break;

      case 'content.get_html':
        const htmlResult = await sendMessageWithRetry(data.tabId, {
          action: 'extractHTML'
        });
        sendResponse(id, action, { html: htmlResult.html });
        break;

      case 'content.execute_script':
        try {
          // Scripts in one tab share a scope, so a const from one call made the
          // next fail ("redeclaration of const d"). A block keeps each one's
          // names to itself and still returns its last expression. A top-level
          // return or await needs a function, and the function's promise is
          // what the result waits for.
          //
          // The retries are safe because these are all parse errors, and nothing
          // in a script that fails to parse has run.
          const script = data.script.replace(/^#!.*/, '');
          // "use strict" is a directive only at the start of the script
          const strict = /^\s*(['"])use strict\1/.test(script) ? '"use strict";' : '';
          let executeResults;
          try {
            executeResults = await (data.pageRealm
              ? executeUntilNavigated(data.tabId, pageRealmCode(script))
              : executeUntilNavigated(data.tabId, `{\n${script}\n}`, strict));
          } catch (error) {
            // Never run again outside the page, where it would find nothing of the page's
            if (data.pageRealm) throw error;
            if (/return not in function|await .*is only valid/.test(error.message)) {
              executeResults = await executeUntilNavigated(data.tabId, `(async () => {\n${script}\n})()`);
            } else if (/^redeclaration of var /.test(error.message)) {
              // A var and a function of the same name are legal only outside a block
              executeResults = await executeUntilNavigated(data.tabId, script, strict);
            } else {
              throw error;
            }
          }
          // executeScript returns an array of results from each frame
          const result = executeResults && executeResults.length > 0 ? executeResults[0] : null;
          sendResponse(id, action, { 
            result: result,
            pageRealm: Boolean(data.pageRealm),
            url: await getCurrentTabUrl(data.tabId)
          });
        } catch (scriptError) {
          sendError(id, 'SCRIPT_ERROR', `Script execution failed: ${scriptError.message}`);
        }
        break;

      case 'content.real_input_done':
        await giveTabBack(data.tabId).catch(() => {});
        sendResponse(id, action, { done: true });
        break;

      // Asked before every key: keys go to whatever tab shows in the window
      case 'content.real_input_showing': {
        const tab = await browser.tabs.get(data.tabId).catch(() => null);
        sendResponse(id, action, { showing: Boolean(tab && tab.active && tab.windowId === data.windowId && !settings.paused) });
        break;
      }

      case 'content.caret_to_end':
      case 'content.real_input_prep':
      case 'content.real_pointer_prep':
      case 'content.scroll':
      case 'content.hover':
      case 'content.drag':
      case 'content.click_effect':
      case 'content.check_typed':
      case 'content.real_input_arrived':
      case 'content.snapshot':
      case 'content.read':
      case 'content.wait_check':
      case 'content.dialogs':
      case 'content.find_option':
      case 'content.fetch_json':
      case 'content.click':
      case 'content.type':
      case 'content.press_key':
      case 'content.capture_file_input': {
        const pageAction = { 'content.snapshot': 'snapshot', 'content.read': 'read', 'content.wait_check': 'waitCheck',
          'content.dialogs': 'dialogs', 'content.find_option': 'findOption', 'content.fetch_json': 'fetchJson', 'content.click': 'click',
          'content.type': 'type', 'content.press_key': 'pressKey',
          'content.capture_file_input': 'captureFileInput', 'content.real_input_prep': 'realInputPrep',
          'content.check_typed': 'checkTypedText', 'content.caret_to_end': 'caretToEnd', 'content.real_pointer_prep': 'realPointerPrep',
          'content.real_input_arrived': 'realInputArrived',
          'content.hover': 'hover', 'content.scroll': 'scroll', 'content.drag': 'drag', 'content.click_effect': 'clickEffect' }[action];
        // Real input posted to the window lands in the tab showing in it
        if (data.activate) await showForRealInput(data, replySockets.get(id));
        if (data.needsShow) {
          sendResponse(id, action, { needsShow: true });
          break;
        }
        const pageResult = await sendMessageWithRetry(data.tabId, { action: pageAction, data });
        if (data.agentWindow && pageResult) pageResult.agentWindow = true;
        if (data.ownWindow && pageResult) pageResult.ownWindow = true;
        if (data.windowPreface && pageResult) pageResult.windowPreface = data.windowPreface;
        if (data.activate && pageResult) pageResult.windowId = data.windowId;
        if (pageResult && pageResult.error) {
          sendError(id, 'PAGE_ERROR', pageResult.error);
        } else {
          sendResponse(id, action, pageResult);
        }
        break;
      }

      // Files arrive in base64 chunks small enough for one WebSocket message
      // each, and are rebuilt here into File objects, which the content script
      // receives intact because extension messages are structured-cloned.
      case 'content.upload_begin':
        pendingUploads.set(data.uploadId, data.files.map(file => ({ ...file, parts: [] })));
        sendResponse(id, action, { ok: true });
        break;

      case 'content.upload_chunk': {
        const upload = pendingUploads.get(data.uploadId);
        if (!upload) {
          sendError(id, 'UPLOAD_ERROR', `Unknown upload ${data.uploadId}`);
          break;
        }
        upload[data.fileIndex].parts.push(Uint8Array.fromBase64
          ? Uint8Array.fromBase64(data.data)
          : Uint8Array.from(atob(data.data), c => c.charCodeAt(0)));
        sendResponse(id, action, { ok: true });
        break;
      }

      case 'content.upload_finish': {
        const upload = pendingUploads.get(data.uploadId);
        pendingUploads.delete(data.uploadId);
        if (!upload) {
          sendError(id, 'UPLOAD_ERROR', `Unknown upload ${data.uploadId}`);
          break;
        }
        const files = upload.map(file => new File(file.parts, file.name, { type: file.type || '' }));
        const pageResult = await sendMessageWithRetry(data.tabId, {
          action: 'setFiles',
          data: { files, relativePaths: upload.map(file => file.relativePath), ref: data.ref, selector: data.selector }
        });
        if (pageResult && pageResult.error) {
          sendError(id, 'PAGE_ERROR', pageResult.error);
        } else {
          sendResponse(id, action, pageResult);
        }
        break;
      }

      // "Copy Image": an image on a page, or a file sent the way uploads are,
      // goes on the system clipboard as PNG, ready for content.paste or for
      // the person to paste with Ctrl+V.
      case 'content.copy_image': {
        let blob;
        let source;
        if (data.uploadId) {
          const upload = pendingUploads.get(data.uploadId);
          pendingUploads.delete(data.uploadId);
          if (!upload) {
            sendError(id, 'UPLOAD_ERROR', `Unknown upload ${data.uploadId}`);
            break;
          }
          blob = new Blob(upload[0].parts, { type: upload[0].type || '' });
          source = upload[0].name;
        } else {
          const image = await sendMessageWithRetry(data.tabId, { action: 'imageSource', data });
          if (image && image.error) {
            sendError(id, 'PAGE_ERROR', image.error);
            break;
          }
          if (image.bytes) {
            blob = new Blob([image.bytes]);
          } else {
            const response = await fetch(image.src, { credentials: 'include' });
            if (!response.ok) {
              sendError(id, 'FETCH_ERROR', `Could not load the image (${response.status}): ${image.src}`);
              break;
            }
            blob = await response.blob();
          }
          source = image.target;
        }
        const png = await imageAsPng(blob);
        await browser.clipboard.setImageData(png.bytes, 'png');
        sendResponse(id, action, { copied: source, width: png.width, height: png.height });
        break;
      }

      case 'content.paste': {
        const pageResult = await sendMessageWithRetry(data.tabId, { action: 'paste', data });
        if (pageResult && pageResult.error) {
          sendError(id, 'PAGE_ERROR', pageResult.error);
        } else {
          sendResponse(id, action, pageResult);
        }
        break;
      }

      // A hash of what is on the clipboard, never the contents, so the server
      // can tell whether the agent's own copy is still there before it pastes.
      // On Windows the server reads the clipboard's change counter instead.
      case 'content.clipboard_fingerprint': {
        const parts = [];
        try {
          for (const item of await navigator.clipboard.read()) {
            for (const type of item.types) {
              const blob = await item.getType(type);
              parts.push(type, new Uint8Array(await blob.arrayBuffer()));
            }
          }
        } catch (error) {
          try {
            parts.push('text', await navigator.clipboard.readText());
          } catch (fallback) {
            sendError(id, 'CLIPBOARD_ERROR', `Could not read the clipboard: ${fallback.message}`);
            break;
          }
        }
        const encoder = new TextEncoder();
        const chunks = parts.map(part => typeof part === 'string' ? encoder.encode(part + ' ') : part);
        const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
        let offset = 0;
        for (const chunk of chunks) {
          all.set(chunk, offset);
          offset += chunk.length;
        }
        const digest = await crypto.subtle.digest('SHA-256', all);
        sendResponse(id, action, { fingerprint: [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('') });
        break;
      }

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown content action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `Content API error: ${error.message}`);
  }
}

// The clipboard takes PNG or JPEG only, so a WebP or GIF is redrawn as PNG
async function imageAsPng(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  return { bytes: await png.arrayBuffer(), width: bitmap.width, height: bitmap.height };
}

// Navigation handlers
async function handleNavigationAction(id, action, data) {
  try {
    switch (action) {
      case 'navigation.go_to_url':
        sendResponse(id, action, { success: true,
          loaded: await navigated(data.tabId, () => browser.tabs.update(data.tabId, { url: data.url })) });
        break;

      case 'navigation.back':
        sendResponse(id, action, { success: true,
          loaded: await navigated(data.tabId, () => browser.tabs.goBack(data.tabId)) });
        break;

      case 'navigation.forward':
        sendResponse(id, action, { success: true,
          loaded: await navigated(data.tabId, () => browser.tabs.goForward(data.tabId)) });
        break;

      case 'navigation.reload':
        sendResponse(id, action, { success: true,
          loaded: await navigated(data.tabId, () => browser.tabs.reload(data.tabId, { bypassCache: data.bypassCache || false })) });
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown navigation action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `Navigation API error: ${error.message}`);
  }
}

// Bookmarks handlers
async function handleBookmarksAction(id, action, data) {
  try {
    switch (action) {
      case 'bookmarks.list':
        let bookmarks;

        // Check if folder filtering is requested
        if (data && data.folderId) {
          try {
            // Get bookmarks from specific folder
            const folderChildren = await browser.bookmarks.getChildren(data.folderId);
            bookmarks = folderChildren.map(node => ({
              id: node.id,
              title: node.title,
              url: node.url,
              isFolder: !node.url,
              parentId: node.parentId
            }));
          } catch (folderError) {
            // Handle invalid folder ID
            sendError(id, 'INVALID_FOLDER_ID', `Invalid folder ID: ${data.folderId}. ${folderError.message}`);
            return;
          }
        } else {
          // Get all bookmarks (existing behavior)
          const bookmarkTree = await browser.bookmarks.getTree();
          // Flatten the tree structure into a flat array
          function flattenBookmarks(nodes) {
            let result = [];
            for (const node of nodes) {
              // Add current node if it's a folder or has a URL (bookmark)
              result.push({
                id: node.id,
                title: node.title,
                url: node.url,
                isFolder: !node.url,
                parentId: node.parentId
              });
              // Recursively add children
              if (node.children) {
                result = result.concat(flattenBookmarks(node.children));
              }
            }
            return result;
          }
          bookmarks = flattenBookmarks(bookmarkTree);
        }

        sendResponse(id, action, { bookmarks });
        break;

      case 'bookmarks.search':
        const searchResults = await browser.bookmarks.search(data.query);
        sendResponse(id, action, { bookmarks: searchResults });
        break;

      case 'bookmarks.create':
        const newBookmark = await browser.bookmarks.create({
          parentId: data.parentId,
          title: data.title,
          url: data.url
        });
        sendResponse(id, action, { bookmark: newBookmark });
        break;

      case 'bookmarks.createFolder':
        const newFolder = await browser.bookmarks.create({
          parentId: data.parentId,
          title: data.title
          // No URL - creates a folder
        });
        sendResponse(id, action, { folder: newFolder });
        break;

      case 'bookmarks.update':
        const updateData = {};
        if (data.title !== undefined) {
          updateData.title = data.title;
        }
        if (data.url !== undefined) {
          updateData.url = data.url;
        }
        const updatedBookmark = await browser.bookmarks.update(data.bookmarkId, updateData);
        sendResponse(id, action, { bookmark: updatedBookmark });
        break;

      case 'bookmarks.delete':
        await browser.bookmarks.remove(data.bookmarkId);
        sendResponse(id, action, { success: true });
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown bookmarks action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `Bookmarks API error: ${error.message}`);
  }
}

// Windows handlers
async function handleWindowsAction(id, action, data) {
  try {
    switch (action) {
      case 'windows.list':
        const windows = await browser.windows.getAll({
          populate: data.populate !== false, // default to true
          windowTypes: ['normal', 'popup', 'panel', 'devtools']
        });
        sendResponse(id, action, { windows });
        break;

      case 'windows.get':
        if (!data.windowId) {
          sendError(id, 'INVALID_PARAMETER', 'windowId is required for windows.get');
          return;
        }
        const window = await browser.windows.get(data.windowId, {
          populate: data.populate !== false
        });
        sendResponse(id, action, { window });
        break;

      case 'windows.get_current':
        const currentWindow = await browser.windows.getCurrent({
          populate: data.populate !== false
        });
        sendResponse(id, action, { window: currentWindow });
        break;

      case 'windows.create': {
        const createOptions = {};
        if (data.url) createOptions.url = data.url;
        if (data.type) createOptions.type = data.type;
        if (data.state) createOptions.state = data.state;
        if (data.width) createOptions.width = data.width;
        if (data.height) createOptions.height = data.height;
        if (data.top) createOptions.top = data.top;
        if (data.left) createOptions.left = data.left;
        if (data.incognito !== undefined) createOptions.incognito = data.incognito;

        // Firefox always focuses a new window: its schema marks `focused: false` as
        // "Opening inactive windows is not supported" and ignores it. So for a
        // background window, hand focus back to the window that had it. If no
        // Firefox window had focus, there is nothing of ours to hand it back to.
        const previous = data.focused === false ? await browser.windows.getLastFocused() : null;
        let newWindow = await browser.windows.create(createOptions);
        if (previous?.focused) {
          await browser.windows.update(previous.id, { focused: true });
          newWindow = await browser.windows.get(newWindow.id, { populate: true });
        }
        sendResponse(id, action, { window: newWindow });
        break;
      }

      case 'windows.close':
        if (!data.windowId) {
          sendError(id, 'INVALID_PARAMETER', 'windowId is required for windows.close');
          return;
        }
        await browser.windows.remove(data.windowId);
        sendResponse(id, action, { success: true, windowId: data.windowId });
        break;

      case 'windows.focus':
        if (!data.windowId) {
          sendError(id, 'INVALID_PARAMETER', 'windowId is required for windows.focus');
          return;
        }
        await browser.windows.update(data.windowId, { focused: true });
        // Windows may refuse a background process, and the update still succeeds
        await new Promise(resolve => setTimeout(resolve, 150));
        sendResponse(id, action, { success: true, windowId: data.windowId,
          focused: (await browser.windows.get(data.windowId)).focused });
        break;

      case 'windows.update':
        if (!data.windowId) {
          sendError(id, 'INVALID_PARAMETER', 'windowId is required for windows.update');
          return;
        }
        const updateOptions = {};
        if (data.state) updateOptions.state = data.state;
        if (data.focused !== undefined) updateOptions.focused = data.focused;
        if (data.width) updateOptions.width = data.width;
        if (data.height) updateOptions.height = data.height;
        if (data.top !== undefined) updateOptions.top = data.top;
        if (data.left !== undefined) updateOptions.left = data.left;
        
        const updatedWindow = await browser.windows.update(data.windowId, updateOptions);
        sendResponse(id, action, { window: updatedWindow });
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown windows action: ${action}`);
    }
  } catch (error) {
    // Handle specific window errors
    if (error.message && error.message.includes('No window with id')) {
      sendError(id, 'WINDOW_NOT_FOUND', `Window with ID ${data.windowId} not found`);
    } else if (error.message && error.message.includes('Invalid window state')) {
      sendError(id, 'INVALID_WINDOW_STATE', error.message);
    } else if (error.message && error.message.includes('Invalid window type')) {
      sendError(id, 'INVALID_WINDOW_TYPE', error.message);
    } else {
      sendError(id, 'API_ERROR', `Windows API error: ${error.message}`);
    }
  }
}

// REMOVED: onStartup listener to prevent race conditions during testing
// Extension will only connect on explicit user actions or valid storage events

// Request monitoring state
const activeMonitors = new Map(); // monitor_id -> monitor config
const capturedRequests = new Map(); // monitor_id -> array of requests
const requestDetails = new Map(); // request_id -> full request details
const capturedResponseBodies = new Map(); // request_id -> response body data
const MAX_STORED_RESPONSE_BODIES = 200;

// WebRequest listener functions
let onBeforeRequestListener = null;
let onBeforeSendHeadersListener = null;
let onSendHeadersListener = null;
let onHeadersReceivedListener = null;
let onResponseStartedListener = null;
let onCompletedListener = null;
let onErrorOccurredListener = null;


function startWebRequestMonitoring(monitor) {
  console.log(`🔍 Starting WebRequest monitoring for monitor ${monitor.id}`);
  setupWebRequestListeners();
}

function setupWebRequestListeners() {
  if (onBeforeRequestListener) {
    // Already set up
    return;
  }

  console.log('🔧 Setting up WebRequest API listeners');

  // Before request - captures initial request data
  onBeforeRequestListener = function(details) {
    handleWebRequestEvent('onBeforeRequest', details);
    captureResponseBody(details);
  };

  // Headers received - captures response headers and status
  onHeadersReceivedListener = function(details) {
    handleWebRequestEvent('onHeadersReceived', details);
  };

  // Completed - captures final timing and status
  onCompletedListener = function(details) {
    handleWebRequestEvent('onCompleted', details);
  };

  // Error - captures failed requests
  onErrorOccurredListener = function(details) {
    handleWebRequestEvent('onErrorOccurred', details);
  };

  // "blocking" is what makes captureResponseBody possible, not a wish to block
  // anything: Firefox only lets filterResponseData reach a request whose
  // extension registered a blocking listener for it. The listener returns
  // nothing, so no request is delayed, cancelled or redirected.
  browser.webRequest.onBeforeRequest.addListener(
    onBeforeRequestListener,
    { urls: ["<all_urls>"] },
    ["requestBody", "blocking"]
  );

  browser.webRequest.onHeadersReceived.addListener(
    onHeadersReceivedListener,
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );

  browser.webRequest.onCompleted.addListener(
    onCompletedListener,
    { urls: ["<all_urls>"] }
  );

  browser.webRequest.onErrorOccurred.addListener(
    onErrorOccurredListener,
    { urls: ["<all_urls>"] }
  );

  console.log('✅ WebRequest listeners registered');
}

// Drop every monitor and everything they captured.
//
// A monitor lives in this page, which outlives any one server, and only the
// client that started it knows its id. Once the connection carrying that client
// is gone the monitor can never be read or stopped again, while it goes on
// holding the webRequest listeners up and filtering response bodies for nobody.
// The captured data goes with the monitors for the same reason: the request ids
// that reach it come from requests.list_captured.
function clearAllMonitors(reason) {
  const monitorCount = activeMonitors.size;

  activeMonitors.clear();
  capturedRequests.clear();
  requestDetails.clear();
  capturedResponseBodies.clear();

  if (monitorCount > 0) {
    stopWebRequestMonitoring();
    console.log(`🧹 Cleared ${monitorCount} monitor(s): ${reason}`);
  }
}

function stopWebRequestMonitoring() {
  if (activeMonitors.size > 0) {
    // Still have active monitors
    return;
  }

  console.log('🛑 Stopping WebRequest monitoring - removing listeners');

  if (onBeforeRequestListener) {
    browser.webRequest.onBeforeRequest.removeListener(onBeforeRequestListener);
    onBeforeRequestListener = null;
  }

  if (onHeadersReceivedListener) {
    browser.webRequest.onHeadersReceived.removeListener(onHeadersReceivedListener);
    onHeadersReceivedListener = null;
  }

  if (onCompletedListener) {
    browser.webRequest.onCompleted.removeListener(onCompletedListener);
    onCompletedListener = null;
  }

  if (onErrorOccurredListener) {
    browser.webRequest.onErrorOccurred.removeListener(onErrorOccurredListener);
    onErrorOccurredListener = null;
  }

  console.log('✅ WebRequest listeners removed');
}

function handleWebRequestEvent(eventType, details) {
  // Check if any monitor should capture this request
  for (const [monitorId, monitor] of activeMonitors) {
    if (shouldCaptureRequest(monitor, details)) {
      captureRequestEvent(monitorId, eventType, details);
    }
  }
}

function shouldCaptureRequest(monitor, details) {
  // Check tab filter
  if (monitor.tab_id && details.tabId !== monitor.tab_id) {
    return false;
  }

  // Check URL patterns
  if (monitor.url_patterns && monitor.url_patterns.length > 0) {
    const url = details.url;
    return monitor.url_patterns.some(pattern => {
      // <all_urls> is not glob syntax, but it is what a WebExtensions caller
      // reaches for, and as a glob it matches nothing at all.
      if (pattern === '*' || pattern === '<all_urls>') return true;

      // Convert glob pattern to regex
      const regexPattern = pattern
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');

      try {
        return new RegExp(regexPattern).test(url);
      } catch (e) {
        console.warn(`Invalid URL pattern: ${pattern}`, e);
        return false;
      }
    });
  }

  return true; // No filters, capture all
}

function captureRequestEvent(monitorId, eventType, details) {
  const requestId = details.requestId;
  const timestamp = new Date().toISOString();

  // One record per request id, shared by every monitor that matches it.
  //
  // The WebRequest API delivers each event once however many monitors want it,
  // and requests.get_content reads the record by request id alone. Anything
  // per-monitor therefore has to be keyed by monitor: listed_by holds the
  // monitors that already have this request in capturedRequests, so each of
  // them lists it exactly once.
  let request = requestDetails.get(requestId);
  if (!request) {
    request = {
      request_id: requestId,
      url: details.url,
      method: details.method || 'GET',
      tab_id: details.tabId,
      frame_id: details.frameId,
      type: details.type,
      timestamp: timestamp,
      events: [],
      listed_by: new Set()
    };
    requestDetails.set(requestId, request);
  }

  // Add event data
  const event = {
    type: eventType,
    timestamp: timestamp,
    timeStamp: details.timeStamp
  };

  switch (eventType) {
    case 'onBeforeRequest':
      event.url = details.url;
      event.method = details.method;
      event.requestBody = details.requestBody;
      break;

    case 'onHeadersReceived':
      event.responseHeaders = details.responseHeaders;
      event.statusCode = details.statusCode;
      event.statusLine = details.statusLine;
      request.status_code = details.statusCode;
      request.response_headers = details.responseHeaders;

      // Extract content length and type from headers
      if (details.responseHeaders) {
        for (const header of details.responseHeaders) {
          if (header.name.toLowerCase() === 'content-length') {
            request.response_content_length = parseInt(header.value) || 0;
          }
          if (header.name.toLowerCase() === 'content-type') {
            request.response_content_type = header.value;
          }
        }
      }
      break;

    case 'onCompleted':
      event.statusCode = details.statusCode;
      request.status_code = details.statusCode;
      request.completed = true;
      request.duration_ms = details.timeStamp - (request.events[0]?.timeStamp || details.timeStamp);

      break;

    case 'onErrorOccurred':
      event.error = details.error;
      request.error = details.error;
      request.completed = true;
      break;
  }

  request.events.push(event);

  // If request is complete, add to captured list
  if (request.completed && !request.listed_by.has(monitorId)) {
    const captured = capturedRequests.get(monitorId) || [];
    captured.push({
      request_id: requestId,
      url: request.url,
      method: request.method,
      status_code: request.status_code,
      duration_ms: request.duration_ms || 0,
      timestamp: request.timestamp,
      tab_id: request.tab_id,
      type: request.type,
      error: request.error,
      response_size_bytes: request.response_content_length || 0,
      response_content_type: request.response_content_type || null
    });
    capturedRequests.set(monitorId, captured);
    request.listed_by.add(monitorId);
  }
}

// Keep a copy of one request's response body for requests.get_content.
//
// Call from onBeforeRequest only; the response stream can no longer be tapped
// once it has started. Does nothing unless an active monitor matches the
// request and asked for response bodies. What it keeps lands in
// capturedResponseBodies under details.requestId, the same id
// requests.list_captured reports.
//
// browser.webRequest.filterResponseData puts this code in the path of the bytes
// on their way to the page, so every byte read here has to be written back or
// the page gets a truncated response. That is why write() comes first and the
// bookkeeping cannot throw past it. Firefox has already undone any
// Content-Encoding by this point, so the bytes are the real body. Only the
// first max_body_size of them are kept, but all of them are counted, so a body
// kept in part -- or not at all, for its content type -- still reports its
// full size.
function captureResponseBody(details) {
  let monitor = null;
  for (const activeMonitor of activeMonitors.values()) {
    if (activeMonitor.options?.capture_response_bodies &&
        shouldCaptureRequest(activeMonitor, details)) {
      monitor = activeMonitor;
      break;
    }
  }

  if (!monitor) {
    return;
  }

  let filter;
  try {
    filter = browser.webRequest.filterResponseData(details.requestId);
  } catch (error) {
    // Not every request can be filtered - a cached alt-data response and a
    // redirect both refuse. The request is still captured, just without a body.
    console.log(`No response filter for ${details.url}: ${error.message}`);
    return;
  }

  const maxSize = monitor.options.max_body_size || 50000;
  const kept = [];
  let totalBytes = 0;
  let keptBytes = 0;
  let truncated = false;

  filter.ondata = (event) => {
    filter.write(event.data);

    try {
      totalBytes += event.data.byteLength;

      const room = maxSize - keptBytes;
      if (room <= 0) {
        truncated = true;
        return;
      }

      const chunk = event.data.byteLength > room ? event.data.slice(0, room) : event.data;
      if (chunk.byteLength < event.data.byteLength) {
        truncated = true;
      }
      kept.push(chunk);
      keptBytes += chunk.byteLength;
    } catch (error) {
      console.error(`Error buffering response body for ${details.url}: ${error.message}`);
    }
  };

  filter.onstop = () => {
    filter.close();

    try {
      storeResponseBody(details.requestId, monitor, kept, totalBytes, truncated);
    } catch (error) {
      console.error(`Error storing response body for ${details.url}: ${error.message}`);
    }
  };

  filter.onerror = () => {
    console.log(`Response filter for ${details.url} stopped: ${filter.error}`);
  };
}

// Record what captureResponseBody read, as text when the content type allows it.
//
// size_bytes is the whole body even when content is null, so a caller that
// cannot get the bytes still learns how many there were.
//
// Only the last MAX_STORED_RESPONSE_BODIES are kept. A monitor on "*" sees
// every request the browser makes, and holding max_body_size for each of them
// would grow without limit for as long as monitoring runs. The size recorded on
// the request itself survives eviction, so an evicted request still reports how
// large its body was.
function storeResponseBody(requestId, monitor, chunks, totalBytes, truncated) {
  const requestDetail = requestDetails.get(requestId);
  const contentType = requestDetail?.response_content_type || '';

  if (requestDetail) {
    requestDetail.response_body_size = totalBytes;
  }

  const wanted = shouldCaptureContentType(contentType, monitor.options.content_types_to_capture);

  capturedResponseBodies.set(requestId, {
    content: wanted ? decodeResponseText(chunks, contentType) : null,
    content_type: contentType || null,
    size_bytes: totalBytes,
    truncated: truncated
  });

  while (capturedResponseBodies.size > MAX_STORED_RESPONSE_BODIES) {
    capturedResponseBodies.delete(capturedResponseBodies.keys().next().value);
  }
}

// Whether a response's content type is one the monitor asked to capture.
//
// An empty captureTypes means every type. A response with no content type at
// all matches nothing, since there is no way to tell what it holds.
function shouldCaptureContentType(contentType, captureTypes) {
  if (!captureTypes || captureTypes.length === 0) {
    return true;
  }
  if (!contentType) {
    return false;
  }

  return captureTypes.some(type => {
    if (type.includes('*')) {
      return contentType.startsWith(type.split('/')[0]);
    }
    return contentType.includes(type);
  });
}

// Join response chunks into a string, or null if the body is not text.
//
// Honours the charset the response declared, falling back to UTF-8 when it
// names one TextDecoder does not know.
function decodeResponseText(chunks, contentType) {
  if (!/^\s*(text\/|application\/(json|xml|javascript|xhtml\+xml))/i.test(contentType)) {
    return null;
  }

  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }

  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch (error) {
    return new TextDecoder('utf-8').decode(body);
  }
}

// Request monitoring handlers
async function handleRequestsAction(id, action, data) {
  try {
    switch (action) {
      case 'requests.start_monitoring':
        const monitor_id = `mon_${Date.now()}`;
        const monitor = {
          id: monitor_id,
          url_patterns: data.url_patterns || [],
          options: data.options || {},
          tab_id: data.tab_id || null,
          started_at: new Date().toISOString(),
          status: 'active'
        };

        // Register the monitor before the listeners go up, so the first request
        // through onBeforeRequest can already find it and tap its body.
        activeMonitors.set(monitor_id, monitor);
        capturedRequests.set(monitor_id, []);
        startWebRequestMonitoring(monitor);

        sendResponse(id, action, {
          monitor_id: monitor_id,
          status: 'active',
          started_at: monitor.started_at,
          url_patterns: monitor.url_patterns,
          options: monitor.options
        });
        break;

      case 'requests.stop_monitoring':
        const monitorToStop = activeMonitors.get(data.monitor_id);
        if (!monitorToStop) {
          sendError(id, 'MONITOR_NOT_FOUND', `Monitor ${data.monitor_id} not found`);
          break;
        }

        // Calculate statistics
        const captured = capturedRequests.get(data.monitor_id) || [];
        const startTime = new Date(monitorToStop.started_at).getTime();
        const stopTime = Date.now();
        const durationSeconds = (stopTime - startTime) / 1000;

        // Remove monitor
        activeMonitors.delete(data.monitor_id);

        // Stop listeners if no more monitors
        if (activeMonitors.size === 0) {
          stopWebRequestMonitoring();
        }

        sendResponse(id, action, {
          monitor_id: data.monitor_id,
          status: 'stopped',
          stopped_at: new Date().toISOString(),
          total_requests_captured: captured.length,
          statistics: {
            duration_seconds: durationSeconds,
            requests_per_second: captured.length / Math.max(durationSeconds, 1),
            total_data_size: captured.reduce((sum, req) => sum + (req.response_size_bytes || 0), 0)
          }
        });
        break;

      case 'requests.list_captured':
        // An id nobody knows is an error rather than an empty list, which reads
        // the same as a monitor that is running and has caught nothing yet.
        // Monitors do not always end where the caller ended them: losing the
        // server connection clears every one of them.
        if (!capturedRequests.has(data.monitor_id)) {
          sendError(id, 'MONITOR_NOT_FOUND',
            `Monitor ${data.monitor_id} not found. It was never started, or the connection that started it has since closed.`);
          break;
        }

        const monitorRequests = capturedRequests.get(data.monitor_id);

        sendResponse(id, action, {
          monitor_id: data.monitor_id,
          total_requests: monitorRequests.length,
          requests: monitorRequests.map(req => ({
            request_id: req.request_id,
            url: req.url,
            method: req.method,
            status_code: req.status_code,
            duration_ms: req.duration_ms,
            timestamp: req.timestamp,
            tab_id: req.tab_id,
            type: req.type,
            error: req.error
          }))
        });
        break;

      case 'requests.get_content':
        const requestDetail = requestDetails.get(data.request_id);
        if (!requestDetail) {
          sendError(id, 'REQUEST_NOT_FOUND', `Request ${data.request_id} not found`);
          break;
        }

        // Extract headers from events
        let requestHeaders = {};
        let responseHeaders = {};
        let requestBody = null;

        for (const event of requestDetail.events) {
          if (event.type === 'onBeforeRequest' && event.requestBody) {
            requestBody = event.requestBody;
          }
          if (event.type === 'onHeadersReceived' && event.responseHeaders) {
            responseHeaders = event.responseHeaders.reduce((acc, header) => {
              acc[header.name] = header.value;
              return acc;
            }, {});
          }
        }


        sendResponse(id, action, {
          request_id: data.request_id,
          request_headers: requestHeaders,
          response_headers: responseHeaders,
          request_body: {
            included: !!requestBody,
            content: requestBody ? JSON.stringify(requestBody) : null,
            content_type: requestHeaders['content-type'] || null,
            encoding: 'utf-8',
            size_bytes: requestBody ? JSON.stringify(requestBody).length : 0,
            truncated: false,
            saved_to_file: null
          },
          response_body: (() => {
            const capturedBody = capturedResponseBodies.get(data.request_id);

            if (capturedBody && capturedBody.content !== null) {
              return {
                included: true,
                content: capturedBody.content,
                content_type: capturedBody.content_type,
                encoding: 'utf-8',
                size_bytes: capturedBody.size_bytes,
                truncated: capturedBody.truncated,
                saved_to_file: null,
                note: "Response body read from the response stream"
              };
            }

            // No body to hand back, so say which of the reasons it was and give
            // the size anyway. The measured size is the body Firefox actually
            // delivered; Content-Length is only what the server claimed, and is
            // absent from most compressed responses.
            let note;
            if (!capturedBody) {
              note = "Response body not captured: monitoring did not ask for response bodies, or the response could not be filtered";
            } else if (capturedBody.content_type) {
              note = `Response body not captured: ${capturedBody.content_type} is not one of content_types_to_capture, or is not text`;
            } else {
              note = "Response body not captured: the response declared no content type";
            }

            const measured = requestDetail.response_body_size;
            const declared = requestDetail.response_content_length;

            return {
              included: false,
              content: null,
              content_type: responseHeaders['content-type'] || requestDetail.response_content_type || null,
              encoding: null,
              size_bytes: measured !== undefined ? measured : (declared !== undefined ? declared : null),
              truncated: false,
              saved_to_file: null,
              note: note
            };
          })()
        });
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown requests action: ${action}`);
    }
  } catch (error) {
    sendError(id, 'API_ERROR', `Requests API error: ${error.message}`);
  }
}

// Test helper action handler
async function handleTestAction(id, action, data) {
  try {
    switch (action) {
      case 'test.get_popup_state':
        await handleGetPopupState(id, data);
        break;
        
      case 'test.get_options_state':
        await handleGetOptionsState(id, data);
        break;
        
      case 'test.get_storage_values':
        await handleGetStorageValues(id, data);
        break;
        
      case 'test.validate_ui_sync':
        await handleValidateUISync(id, data);
        break;
        
      case 'test.refresh_ui_state':
        await handleRefreshUIState(id, data);
        break;
        
      case 'test.visit_url':
        await handleVisitURL(id, data);
        break;
        
      case 'test.visit_multiple_urls':
        await handleVisitMultipleURLs(id, data);
        break;
        
      case 'test.clear_test_history':
        await handleClearTestHistory(id, data);
        break;
        

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown test action: ${action}`);
    }
  } catch (error) {
    console.error(`Error handling test action ${action}:`, error);
    sendError(id, 'TEST_ERROR', `Test action failed: ${error.message}`, { action, error: error.toString() });
  }
}

// Get current popup display state
async function handleGetPopupState(id, data) {
  try {
    const storageConfig = await browser.storage.sync.get({
      hostname: 'localhost',
      port: 8765,
      retryInterval: 5000,
      maxRetries: -1,
      pingTimeout: 5000,
      testPort: null,
      testHostname: null
    });
    
    // Calculate effective values (same logic as popup.js)
    const effectiveHostname = storageConfig.testHostname || storageConfig.hostname || 'localhost';
    const effectivePort = storageConfig.testPort || storageConfig.port || 8765;
    const serverUrl = `ws://${effectiveHostname}:${effectivePort}`;
    const hasTestOverrides = storageConfig.testPort !== null || storageConfig.testHostname !== null;
    
    sendResponse(id, 'test.get_popup_state', {
      serverUrl: serverUrl,
      retryInterval: storageConfig.retryInterval,
      maxRetries: storageConfig.maxRetries,
      pingTimeout: storageConfig.pingTimeout,
      hasTestOverrides: hasTestOverrides,
      effectiveHostname: effectiveHostname,
      effectivePort: effectivePort,
      testIndicatorShown: hasTestOverrides,
      storageValues: storageConfig
    });
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to get popup state: ${error.message}`);
  }
}

// Get current options page display state  
async function handleGetOptionsState(id, data) {
  try {
    const storageConfig = await browser.storage.sync.get({
      hostname: 'localhost',
      port: 8765,
      retryInterval: 5000,
      maxRetries: -1,
      pingTimeout: 5000,
      testPort: null,
      testHostname: null
    });
    
    // Calculate display values (same logic as options.js)
    const displayHostname = storageConfig.testHostname || storageConfig.hostname;
    const displayPort = storageConfig.testPort || storageConfig.port;
    const webSocketUrl = `ws://${displayHostname}:${displayPort}`;
    const hasTestOverrides = storageConfig.testPort !== null || storageConfig.testHostname !== null;
    
    sendResponse(id, 'test.get_options_state', {
      displayHostname: displayHostname,
      displayPort: displayPort,
      retryInterval: storageConfig.retryInterval,
      maxRetries: storageConfig.maxRetries,
      pingTimeout: storageConfig.pingTimeout,
      webSocketUrl: webSocketUrl,
      hasTestOverrides: hasTestOverrides,
      testOverrideWarningShown: hasTestOverrides,
      storageValues: storageConfig
    });
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to get options state: ${error.message}`);
  }
}

// Get raw storage values
async function handleGetStorageValues(id, data) {
  try {
    const storageConfig = await browser.storage.sync.get();
    sendResponse(id, 'test.get_storage_values', storageConfig);
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to get storage values: ${error.message}`);
  }
}

// Validate UI-storage synchronization
async function handleValidateUISync(id, data) {
  try {
    const { expectedValues } = data;
    
    // Get current storage values
    const storageConfig = await browser.storage.sync.get();
    
    // Get popup state
    const popupState = await getPopupStateForValidation(storageConfig);
    
    // Get options state  
    const optionsState = await getOptionsStateForValidation(storageConfig);
    
    // Check storage matches expected values
    let storageMatches = true;
    const issues = [];
    
    if (expectedValues) {
      for (const [key, expectedValue] of Object.entries(expectedValues)) {
        if (storageConfig[key] !== expectedValue) {
          storageMatches = false;
          issues.push(`Storage ${key}: expected ${expectedValue}, got ${storageConfig[key]}`);
        }
      }
    }
    
    // Validate popup displays correct effective values
    const effectiveHostname = storageConfig.testHostname || storageConfig.hostname || 'localhost';
    const effectivePort = storageConfig.testPort || storageConfig.port || 8765;
    
    const popupSyncValid = popupState.effectiveHostname === effectiveHostname && 
                          popupState.effectivePort === effectivePort;
    
    const optionsSyncValid = optionsState.displayHostname === effectiveHostname &&
                            optionsState.displayPort === effectivePort;
    
    if (!popupSyncValid) {
      issues.push(`Popup sync invalid: expected ${effectiveHostname}:${effectivePort}, got ${popupState.effectiveHostname}:${popupState.effectivePort}`);
    }
    
    if (!optionsSyncValid) {
      issues.push(`Options sync invalid: expected ${effectiveHostname}:${effectivePort}, got ${optionsState.displayHostname}:${optionsState.displayPort}`);
    }
    
    sendResponse(id, 'test.validate_ui_sync', {
      popupSyncValid: popupSyncValid,
      optionsSyncValid: optionsSyncValid,
      storageMatches: storageMatches,
      effectiveValues: {
        hostname: effectiveHostname,
        port: effectivePort
      },
      issues: issues
    });
  } catch (error) {
    sendError(id, 'VALIDATION_ERROR', `Failed to validate UI sync: ${error.message}`);
  }
}

// Trigger UI state refresh
async function handleRefreshUIState(id, data) {
  try {
    // This simulates what happens when popup/options pages refresh
    // In practice, this would trigger any cached state to be cleared
    // and force re-reading from storage
    
    // For now, we just confirm the action was received
    sendResponse(id, 'test.refresh_ui_state', {
      refreshed: true,
      popupStateUpdated: true,
      optionsStateUpdated: true,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    sendError(id, 'REFRESH_ERROR', `Failed to refresh UI state: ${error.message}`);
  }
}

// Helper function for validation
async function getPopupStateForValidation(storageConfig) {
  const effectiveHostname = storageConfig.testHostname || storageConfig.hostname || 'localhost';
  const effectivePort = storageConfig.testPort || storageConfig.port || 8765;
  
  return {
    effectiveHostname,
    effectivePort,
    hasTestOverrides: storageConfig.testPort !== null || storageConfig.testHostname !== null
  };
}

// Helper function for validation
async function getOptionsStateForValidation(storageConfig) {
  const displayHostname = storageConfig.testHostname || storageConfig.hostname;
  const displayPort = storageConfig.testPort || storageConfig.port;
  
  return {
    displayHostname,
    displayPort,
    hasTestOverrides: storageConfig.testPort !== null || storageConfig.testHostname !== null
  };
}

// Test Helper: Visit a URL to create browser history
async function handleVisitURL(id, data) {
  try {
    const url = data.url;
    const waitTime = data.waitTime || 8000; // Increased default wait time

    if (!url) {
      sendError(id, 'INVALID_PARAMETERS', 'URL is required for test.visit_url');
      return;
    }

    console.log(`[FoxMCP] Starting visit to URL: ${url}`);

    // Create a new tab with the URL
    const tab = await browser.tabs.create({
      url: url,
      active: false // Don't make it active to avoid disrupting tests
    });

    console.log(`[FoxMCP] Created tab ${tab.id} for URL: ${url}`);

    // Wait for the tab to actually complete loading
    let tabLoaded = false;
    let loadStartTime = Date.now();
    const maxWaitTime = Math.max(waitTime, 10000); // At least 10 seconds

    // Set up a listener for tab updates
    const tabUpdateListener = (tabId, changeInfo, updatedTab) => {
      if (tabId === tab.id && changeInfo.status === 'complete') {
        console.log(`[FoxMCP] Tab ${tab.id} finished loading`);
        tabLoaded = true;
      }
    };

    browser.tabs.onUpdated.addListener(tabUpdateListener);

    try {
      // Wait for either tab to load or timeout
      while (!tabLoaded && (Date.now() - loadStartTime) < maxWaitTime) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }

      if (tabLoaded) {
        console.log(`[FoxMCP] Tab loaded in ${Date.now() - loadStartTime}ms`);
        // Give additional time for history to be recorded
        console.log(`[FoxMCP] Waiting additional time for history recording...`);
        await new Promise(resolve => setTimeout(resolve, 3000));
      } else {
        console.log(`[FoxMCP] Tab did not complete loading within ${maxWaitTime}ms, proceeding anyway`);
        // Still wait the original wait time as fallback
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }

    } finally {
      // Clean up the listener
      browser.tabs.onUpdated.removeListener(tabUpdateListener);
    }

    console.log(`[FoxMCP] Closing tab ${tab.id}`);

    // Close the tab
    await browser.tabs.remove(tab.id);

    console.log(`[FoxMCP] Successfully visited and closed: ${url}`);

    sendResponse(id, 'test.visit_url', {
      success: true,
      url: url,
      tabId: tab.id,
      visitTime: new Date().toISOString(),
      loadTime: Date.now() - loadStartTime,
      tabLoaded: tabLoaded,
      message: `Successfully visited ${url} (loaded: ${tabLoaded})`
    });
    
  } catch (error) {
    sendError(id, 'VISIT_URL_ERROR', `Failed to visit URL: ${error.message}`);
  }
}

// Test Helper: Visit multiple URLs to create test history
async function handleVisitMultipleURLs(id, data) {
  try {
    const urls = data.urls || [];
    const waitTime = data.waitTime || 8000; // Increased time to wait at each URL
    const delayBetween = data.delayBetween || 3000; // Increased delay between visits

    if (!Array.isArray(urls) || urls.length === 0) {
      sendError(id, 'INVALID_PARAMETERS', 'urls array is required for test.visit_multiple_urls');
      return;
    }

    console.log(`[FoxMCP] Starting visit to ${urls.length} URLs`);
    const results = [];

    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      console.log(`[FoxMCP] Visiting URL ${i + 1}/${urls.length}: ${url}`);

      try {
        // Use the same improved logic as single URL visit
        const tab = await browser.tabs.create({
          url: url,
          active: false
        });

        let tabLoaded = false;
        let loadStartTime = Date.now();
        const maxWaitTime = Math.max(waitTime, 10000);

        // Set up tab update listener
        const tabUpdateListener = (tabId, changeInfo, updatedTab) => {
          if (tabId === tab.id && changeInfo.status === 'complete') {
            console.log(`[FoxMCP] Tab ${tab.id} finished loading URL ${i + 1}`);
            tabLoaded = true;
          }
        };

        browser.tabs.onUpdated.addListener(tabUpdateListener);

        try {
          // Wait for tab to load or timeout
          while (!tabLoaded && (Date.now() - loadStartTime) < maxWaitTime) {
            await new Promise(resolve => setTimeout(resolve, 500));
          }

          if (tabLoaded) {
            console.log(`[FoxMCP] URL ${i + 1} loaded in ${Date.now() - loadStartTime}ms`);
            // Extra wait for history recording
            await new Promise(resolve => setTimeout(resolve, 2000));
          } else {
            console.log(`[FoxMCP] URL ${i + 1} did not complete loading within ${maxWaitTime}ms`);
            await new Promise(resolve => setTimeout(resolve, waitTime));
          }

        } finally {
          browser.tabs.onUpdated.removeListener(tabUpdateListener);
        }

        // Close the tab
        await browser.tabs.remove(tab.id);

        results.push({
          url: url,
          success: true,
          tabId: tab.id,
          visitTime: new Date().toISOString(),
          loadTime: Date.now() - loadStartTime,
          tabLoaded: tabLoaded
        });
        
        // Small delay between visits
        if (i < urls.length - 1) {
          await new Promise(resolve => setTimeout(resolve, delayBetween));
        }
        
      } catch (error) {
        results.push({
          url: url,
          success: false,
          error: error.message
        });
      }
    }
    
    const successCount = results.filter(r => r.success).length;
    
    sendResponse(id, 'test.visit_multiple_urls', {
      success: true,
      totalUrls: urls.length,
      successfulVisits: successCount,
      failedVisits: urls.length - successCount,
      results: results,
      message: `Visited ${successCount}/${urls.length} URLs successfully`
    });
    
  } catch (error) {
    sendError(id, 'VISIT_MULTIPLE_URLS_ERROR', `Failed to visit multiple URLs: ${error.message}`);
  }
}

// Test Helper: Clear test history (for cleanup)
async function handleClearTestHistory(id, data) {
  try {
    const urls = data.urls || [];
    const clearAll = data.clearAll || false;
    
    if (clearAll) {
      // Clear all history (use with caution in tests)
      await browser.history.deleteAll();
      
      sendResponse(id, 'test.clear_test_history', {
        success: true,
        action: 'cleared_all',
        message: 'All browser history cleared'
      });
    } else if (urls.length > 0) {
      // Clear specific URLs
      const results = [];
      
      for (const url of urls) {
        try {
          await browser.history.deleteUrl({ url: url });
          results.push({ url: url, success: true });
        } catch (error) {
          results.push({ url: url, success: false, error: error.message });
        }
      }
      
      const successCount = results.filter(r => r.success).length;
      
      sendResponse(id, 'test.clear_test_history', {
        success: true,
        action: 'cleared_specific_urls',
        totalUrls: urls.length,
        successfulClears: successCount,
        failedClears: urls.length - successCount,
        results: results,
        message: `Cleared ${successCount}/${urls.length} URLs from history`
      });
    } else {
      sendError(id, 'INVALID_PARAMETERS', 'Either clearAll:true or urls array is required');
    }
    
  } catch (error) {
    sendError(id, 'CLEAR_HISTORY_ERROR', `Failed to clear test history: ${error.message}`);
  }
}


// ✅ INITIALIZATION: Load config and connect automatically after loading completes
// This ensures storage configuration is fully loaded before connection attempts
console.log('🚀 Extension starting - loading configuration...');

// Initialize extension: load config then connect
async function initializeExtension() {
  updateBadge();
  try {
    console.log('🚀 Initializing extension...');

    await loadConfig();

    console.log('✅ Configuration loaded successfully');

    // Connect after config load
    console.log('🔌 Connecting to MCP server...');
    connectToMCPServer();

  } catch (error) {
    console.error('❌ Failed to initialize extension:', error);
    console.log('🔄 Will retry initialization in 1 second...');
    setTimeout(() => {
      initializeExtension();
    }, 1000);
  }
}

// Start initialization
initializeExtension();
