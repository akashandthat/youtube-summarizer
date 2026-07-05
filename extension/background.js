chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url?.includes('youtube.com/watch')) {
    chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true });
  } else if (changeInfo.status === 'complete' && !tab.url?.includes('youtube.com/watch')) {
    chrome.sidePanel.setOptions({ tabId, enabled: false });
  }
});
