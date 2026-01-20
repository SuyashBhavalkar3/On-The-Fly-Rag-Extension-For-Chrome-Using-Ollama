/**
 * Popup Script for OTF RAG Extension
 * Handles user interface and communication with background service worker
 */

// ============================================================================
// DOM ELEMENTS
// ============================================================================

const apiKeyInput = document.getElementById("apiKey");
const saveKeyBtn = document.getElementById("saveKey");
const keyStatusDiv = document.getElementById("keyStatus");

const questionInput = document.getElementById("question");
const askBtn = document.getElementById("ask");
const answerPre = document.getElementById("answer");

const statusChunks = document.getElementById("statusChunks");
const statusPageLength = document.getElementById("statusPageLength");
const statusApiKey = document.getElementById("statusApiKey");
const statusQueue = document.getElementById("statusQueue");

// ============================================================================
// API KEY MANAGEMENT
// ============================================================================

/**
 * Load and display current API key status
 */
async function loadApiKeyStatus() {
  chrome.storage.local.get("GROQ_API_KEY", (result) => {
    const hasKey = !!result.GROQ_API_KEY;
    if (hasKey) {
      // Mask the key for security
      const key = result.GROQ_API_KEY;
      const masked = key.slice(0, 8) + "..." + key.slice(-4);
      statusApiKey.textContent = masked;
      statusApiKey.className = "value success";
      apiKeyInput.value = "";
      apiKeyInput.placeholder = "API key already set (enter new one to update)";
    } else {
      statusApiKey.textContent = "Not configured";
      statusApiKey.className = "value error";
      keyStatusDiv.textContent = "⚠️ Please set your Groq API key";
      keyStatusDiv.style.color = "#ff9800";
    }
  });
}

/**
 * Save API key to storage and background service worker
 */
saveKeyBtn.addEventListener("click", async () => {
  const key = apiKeyInput.value.trim();

  if (!key) {
    keyStatusDiv.textContent = "❌ Please enter an API key";
    keyStatusDiv.style.color = "#f44336";
    return;
  }

  if (key.length < 20) {
    keyStatusDiv.textContent = "❌ API key seems too short";
    keyStatusDiv.style.color = "#f44336";
    return;
  }

  saveKeyBtn.disabled = true;
  saveKeyBtn.textContent = "Saving...";
  saveKeyBtn.classList.add("loading");

  // Send to background to save
  chrome.runtime.sendMessage(
    { type: "SET_API_KEY", key: key },
    (response) => {
      saveKeyBtn.disabled = false;
      saveKeyBtn.textContent = "Save API Key";
      saveKeyBtn.classList.remove("loading");

      if (response?.success) {
        keyStatusDiv.textContent = "✅ API key saved successfully!";
        keyStatusDiv.style.color = "#4CAF50";
        apiKeyInput.value = "";
        setTimeout(() => loadApiKeyStatus(), 500);
      } else {
        keyStatusDiv.textContent = "❌ Error saving API key";
        keyStatusDiv.style.color = "#f44336";
      }
    }
  );
});

// ============================================================================
// QUESTION HANDLING
// ============================================================================

/**
 * Send question to background and display answer
 */
askBtn.addEventListener("click", async () => {
  const question = questionInput.value.trim();

  if (!question) {
    answerPre.textContent = "⚠️ Please enter a question";
    return;
  }

  askBtn.disabled = true;
  askBtn.textContent = "Thinking...";
  askBtn.classList.add("loading");
  answerPre.textContent = "⏳ Processing...";

  chrome.runtime.sendMessage(
    { type: "USER_QUESTION", question: question },
    (response) => {
      askBtn.disabled = false;
      askBtn.textContent = "Send Question";
      askBtn.classList.remove("loading");

      if (response?.success) {
        answerPre.textContent = response.answer || "No response";
      } else {
        answerPre.textContent = `❌ Error: ${response?.error || "Unknown error"}`;
      }

      // Refresh status
      updateStatus();
    }
  );
});

/**
 * Allow Enter key to send question
 */
questionInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.ctrlKey) {
    askBtn.click();
  }
});

// ============================================================================
// STATUS UPDATES
// ============================================================================

/**
 * Fetch and update status from background service worker
 */
function updateStatus() {
  chrome.runtime.sendMessage(
    { type: "GET_STATUS" },
    (response) => {
      if (response?.success && response.status) {
        const s = response.status;
        statusChunks.textContent = s.vectorStoreSize;
        statusPageLength.textContent = s.pageTextLength.toLocaleString();
        statusQueue.textContent = s.embeddingQueueLength;
        
        if (s.hasApiKey) {
          statusApiKey.textContent = "✓ Configured";
          statusApiKey.className = "value success";
        }
      }
    }
  );
}

/**
 * Periodically update status
 */
setInterval(updateStatus, 2000);

// ============================================================================
// INITIALIZATION
// ============================================================================

document.addEventListener("DOMContentLoaded", () => {
  console.log("[RAG Popup] Popup opened");
  loadApiKeyStatus();
  updateStatus();
});
