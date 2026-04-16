/**
 * background.js — Chrome Extension Service Worker (Manifest V3)
 * Handles extension lifecycle events.
 */

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') {
    console.log('[LinkOpportunities] Extension installed. Open the popup to get started.');
  }
});
