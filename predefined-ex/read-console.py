#!/usr/bin/env python3
# foxmcp-description: Read what the page logged to its console and its uncaught errors; recording starts with the first call on a page and ends when the tab navigates
# foxmcp-args: [--level log|info|warn|error|debug|uncaught] [--pattern TEXT] [--limit 1-500] [--clear]
#
# Wrapping console on every page from the start would change stack locations and
# cost time on pages nobody is debugging, so recording begins with the first call
# on a page. At most 500 entries are kept, and they go when the tab navigates.
#
# The wrappers are installed by the page's own eval, so they belong to the page.
# Wrappers made in the add-on's script scope die with it when the add-on updates
# or reloads, and the page's console then throws "can't access dead object" on
# every call. A page whose security policy blocks eval gets those anyway, and the
# result says so. Ported from upstream FoxMCP (ThinkerYzu/foxmcp #34).

import argparse
import json
import sys

parser = argparse.ArgumentParser(prog="read-console.py", add_help=False)
parser.add_argument("--level", choices=["log", "info", "warn", "error", "debug", "uncaught"])
parser.add_argument("--pattern")
parser.add_argument("--limit", type=int, default=50)
parser.add_argument("--clear", action="store_true")
options = parser.parse_args()
if not 1 <= options.limit <= 500:
    parser.error("--limit must be an integer from 1 to 500")

# Installs the recorder; run by the page's eval, or else in the add-on's scope
# with `scope` standing for the page. Answers whether this call started it.
RECORDER = r"""(scope, wrap) => {
  if (scope.__foxmcpConsole) return false;
  const state = { entries: [], unrecorded: [] };
  Object.defineProperty(scope, '__foxmcpConsole', { value: state });
  const TOO_LONG = {};
  const format = value => {
    try {
      if (value === undefined) return 'undefined';
      if (value === null || typeof value !== 'object') return String(value);
      // Firefox's stack has no message line, so keep the message with it.
      if (value instanceof scope.Error) {
        return value.stack ? String(value) + '\n' + value.stack : String(value);
      }
      // Stops at the cap rather than serialising a whole app state on every call
      let size = 0;
      return JSON.stringify(value, (key, part) => {
        size += key.length + (typeof part === 'string' ? part.length : 8);
        if (size > 2000) throw TOO_LONG;
        return part;
      });
    } catch (error) {
      if (error === TOO_LONG) return Object.prototype.toString.call(value) + ' (over 2000 characters)';
      try {
        return Object.prototype.toString.call(value);
      } catch {
        return '[unformattable]';
      }
    }
  };
  const add = (level, message) => {
    state.entries.push({ level, message: message.slice(0, 2000) });
    if (state.entries.length > 500) state.entries.shift();
  };
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    // A page that froze or replaced console methods must not stop the others from being wrapped.
    try {
      const original = scope.console[name];
      if (typeof original !== 'function') continue;
      scope.console[name] = wrap(function (...values) {
        try {
          add(name, values.map(format).join(' '));
        } catch {
          // Capture failures must not interfere with the page's console.
        }
        return original.call(this || scope.console, ...values);
      });
      // A frozen console ignores the assignment without an error outside strict mode
      if (scope.console[name] === original) state.unrecorded.push(name);
    } catch {
      state.unrecorded.push(name);
    }
  }
  scope.addEventListener('error', wrap(event => add('uncaught',
    `${event.message} (${event.filename}:${event.lineno}:${event.colno})`)));
  scope.addEventListener('unhandledrejection', wrap(event => add('uncaught',
    'Unhandled promise rejection: ' + format(event.reason))));
  return true;
}"""

args = json.dumps([options.level, options.pattern, options.limit, options.clear])
sys.stdout.write("""(() => {
  const [level, pattern, limit, clear] = """ + args + """;
  const recorder = """ + json.dumps(RECORDER) + """;
  const recordHere = """ + RECORDER + """;
  const page = window.wrappedJSObject;
  let started;
  let state;
  let note;
  let installed = false;
  // Tried once: each blocked eval is a violation the site's CSP reporting sees
  if (!globalThis.foxmcpEvalBlocked) {
    try {
      started = page.eval('(' + recorder + ')(window, f => f)');
      installed = true;
    } catch (evalError) {
      globalThis.foxmcpEvalBlocked = true;
    }
  }
  if (installed) {
    // Copied field by field rather than through the page's JSON, which a page
    // can change (Prototype.js gives arrays a toJSON that makes them strings)
    const live = page.__foxmcpConsole;
    state = {
      entries: Array.from(live.entries, entry => ({ level: String(entry.level), message: String(entry.message) })),
      unrecorded: Array.from(live.unrecorded, String),
    };
    if (clear) live.entries.length = 0;
  } else {
    // The page's security policy blocks eval: record from here instead
    const local = globalThis.foxmcpConsoleScope
      || (globalThis.foxmcpConsoleScope = { console: page.console, Error: page.Error,
        addEventListener: (type, listener) => window.addEventListener(type, listener) });
    started = recordHere(local, f => exportFunction(f, window));
    state = local.__foxmcpConsole;
    note = "This page does not allow eval, so the console is recorded from the add-on: if the add-on updates "
      + "or reloads before this tab navigates, the page's console calls fail until it is reloaded";
    if (clear) {
      const kept = state.entries.slice();
      state.entries.length = 0;
      state = { entries: kept, unrecorded: state.unrecorded };
    }
  }
  const entries = state.entries.filter(entry =>
    (!level || entry.level === level || (level === 'error' && entry.level === 'uncaught'))
    && (!pattern || entry.message.includes(pattern))).slice(-limit);
  const result = { started, entries };
  // Methods the page would not let go of: what they log is missing here
  if (state.unrecorded.length) result.unrecorded = state.unrecorded;
  if (note) result.note = note;
  return result;
})()
""")
