/** Opens the popup's page as a window of its own, which stays open while the
 * user looks at another one. */
export async function openPopupWindow(params: Record<string, string>, height = 680): Promise<{ windowId?: number }> {
  const url = chrome.runtime.getURL(`popup.html?${new URLSearchParams(params).toString()}`);
  const created = await chrome.windows.create({ url, type: "popup", width: 380, height, focused: true });
  return { windowId: created?.id };
}
