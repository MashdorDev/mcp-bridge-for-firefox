/*
 * MCP Bridge for Firefox - release highlights
 * Licensed under the MIT License - see LICENSE file for details
 *
 * Shown once in the popup after an update. CHANGELOG.md is the record for
 * people reading the repo; these are for someone who opened the popup: one
 * or two lines per release about what they will notice. A release with
 * nothing a person would notice gets no entry, and the popup just says it
 * updated. No side effects, so the tests can require it directly.
 */

const WHATS_NEW_ENTRIES = [
  {
    version: '1.19.0',
    highlights: [
      'The bridge now tells you here what changed after it updates.',
    ],
  },
];

// Unparseable parts count as 0 rather than throwing: a bad compare must not break the popup
function compareVersions(a, b) {
  const pa = String(a).split('.');
  const pb = String(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = parseInt(pa[i], 10) || 0;
    const nb = parseInt(pb[i], 10) || 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}

// Releases after the last version seen, up to the running one, newest first.
// An entry is written before the manifest bump lands, so one ahead of the
// running version is unreleased and left out. A fresh install has nothing to compare.
function highlightsSince(lastSeen, current, entries = WHATS_NEW_ENTRIES) {
  if (!lastSeen || !current) return [];
  return entries
    .filter(entry => compareVersions(entry.version, lastSeen) > 0 && compareVersions(entry.version, current) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version));
}

// What to remember when the add-on is installed or updated: the popup shows
// what changed since this version. storage.local, not sync: "has this browser
// shown it yet" should not be used up by another computer. Returns null when
// nothing changes.
function versionToRemember({ reason, previousVersion }, current, lastSeenVersion) {
  if (reason === 'install') return current;
  if (reason !== 'update' || !previousVersion || previousVersion === current) return null;
  // Two updates before the popup is opened: keep the older mark so the skipped release still shows
  return lastSeenVersion ? null : previousVersion;
}

if (typeof module !== 'undefined') {
  module.exports = { WHATS_NEW_ENTRIES, compareVersions, highlightsSince, versionToRemember };
}
