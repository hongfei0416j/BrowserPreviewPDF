/**
 * PDF Hover Preview - Popup Script
 */

const toggle = document.getElementById('toggle');

chrome.storage.sync.get({ enabled: true }, (result) => {
  toggle.checked = result.enabled !== false;
});

toggle.addEventListener('change', () => {
  chrome.storage.sync.set({ enabled: toggle.checked });
});
