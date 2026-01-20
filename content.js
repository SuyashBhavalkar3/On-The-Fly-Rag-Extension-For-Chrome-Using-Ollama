/**
 * Content Script for OTF RAG Extension
 * Extracts page text and sends to background service worker
 */

console.log("[RAG Content] Injected into page:", window.location.href);

/**
 * Extract plain text from the current page
 * Limits to 100k chars to avoid memory issues
 */
function extractPageText() {
  try {
    if (!document.body) {
      console.warn("[RAG Content] Document body not ready");
      return "";
    }
    const text = document.body.innerText || "";
    const limited = text.slice(0, 100000);
    console.log("[RAG Content] Extracted text length:", limited.length);
    return limited;
  } catch (error) {
    console.error("[RAG Content] Error extracting text:", error);
    return "";
  }
}

/**
 * Send extracted page text to background service worker
 */
function sendPageText() {
  try {
    const pageText = extractPageText();
    if (pageText.length > 0) {
      console.log("[RAG Content] Sending PAGE_TEXT to background...");
      chrome.runtime.sendMessage(
        {
          type: "PAGE_TEXT",
          text: pageText,
          url: window.location.href,
          timestamp: new Date().toISOString()
        },
        (response) => {
          if (chrome.runtime.lastError) {
            console.error("[RAG Content] Message send error:", chrome.runtime.lastError.message);
          } else {
            console.log("[RAG Content] PAGE_TEXT sent successfully, indexed:", response?.indexed);
          }
        }
      );
    } else {
      console.warn("[RAG Content] No text extracted from page");
    }
  } catch (error) {
    console.error("[RAG Content] Fatal error:", error);
  }
}

// Send immediately
sendPageText();

// Retry on page fully loaded
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(sendPageText, 100);
  });
}
window.addEventListener('load', () => {
  setTimeout(sendPageText, 100);
});