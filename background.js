/**
 * Background Service Worker for OTF RAG Extension (MV3)
 * Manages RAG indexing, embeddings, and LLM queries
 * 
 * No ES modules, no npm packages, no Node.js APIs
 */

// ============================================================================
// STATE MANAGEMENT
// ============================================================================

let latestPageText = "";
let GROQ_API_KEY = null;
let vectorStore = [];
let embeddingQueue = [];
let isEmbeddingInProgress = false;

const CONFIG = {
  CHUNK_SIZE: 500,
  CHUNK_OVERLAP: 100,
  MAX_CHUNKS: 8,
  TOP_RESULTS: 4,
  EMBEDDING_RATE_LIMIT_MS: 80,
  GROQ_URL: "https://api.groq.com/openai/v1/chat/completions",
  OLLAMA_URL: "http://localhost:11434/api/embeddings",
  OLLAMA_MODEL: "nomic-embed-text",
  GROQ_MODEL: "llama-3.3-70b-versatile"
};

// ============================================================================
// API KEY MANAGEMENT
// ============================================================================

/**
 * Load Groq API key from chrome.storage.local
 */
function loadApiKey() {
  return new Promise((resolve) => {
    if (GROQ_API_KEY) {
      return resolve(GROQ_API_KEY);
    }
    chrome.storage.local.get("GROQ_API_KEY", (result) => {
      GROQ_API_KEY = result.GROQ_API_KEY || null;
      if (GROQ_API_KEY) {
        console.log("[RAG BG] API key loaded from storage");
      } else {
        console.warn("[RAG BG] No Groq API key found in storage");
      }
      resolve(GROQ_API_KEY);
    });
  });
}

/**
 * Save Groq API key to chrome.storage.local (called from popup if needed)
 */
function saveApiKey(key) {
  return new Promise((resolve) => {
    GROQ_API_KEY = key;
    chrome.storage.local.set({ GROQ_API_KEY: key }, () => {
      console.log("[RAG BG] API key saved to storage");
      resolve();
    });
  });
}

// ============================================================================
// TEXT CHUNKING
// ============================================================================

/**
 * Split text into overlapping chunks
 */
function chunkText(text, size = CONFIG.CHUNK_SIZE, overlap = CONFIG.CHUNK_OVERLAP) {
  const chunks = [];
  let i = 0;
  
  while (i < text.length) {
    const chunk = text.slice(i, i + size);
    if (chunk.trim()) {
      chunks.push(chunk);
    }
    i += size - overlap;
  }
  
  console.log("[RAG BG] Created", chunks.length, "chunks");
  return chunks;
}

// ============================================================================
// EMBEDDINGS via OLLAMA
// ============================================================================

/**
 * Generate embedding for text via Ollama HTTP API
 * Uses response.text() for safe JSON parsing
 */
async function embedText(text) {
  if (!text || text.trim().length === 0) {
    console.warn("[RAG BG] Empty text for embedding");
    return null;
  }

  try {
    console.log("[RAG BG] Fetching embedding from:", CONFIG.OLLAMA_URL);
    
    const response = await fetch(CONFIG.OLLAMA_URL, {
      method: "POST",
      headers: { 
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: CONFIG.OLLAMA_MODEL,
        prompt: text.slice(0, 5000) // Limit to 5k chars per request
      })
    });

    console.log("[RAG BG] Ollama response status:", response.status);

    // Read response body once and reuse
    const rawText = await response.text();
    console.log("[RAG BG] Raw response length:", rawText.length, "First 100 chars:", rawText.slice(0, 100));

    if (!response.ok) {
      console.error("[RAG BG] HTTP", response.status, "error");
      console.error("[RAG BG] Response:", rawText.slice(0, 300));
      console.error("[RAG BG] Troubleshooting:");
      console.error("[RAG BG] - Ollama running? (ollama serve)");
      console.error("[RAG BG] - Model loaded? (ollama pull nomic-embed-text)");
      console.error("[RAG BG] - Correct port? (default: 11434)");
      return null;
    }
    
    if (!rawText || rawText.trim().length === 0) {
      console.error("[RAG BG] Empty response from Ollama");
      return null;
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch (parseError) {
      console.error("[RAG BG] JSON parse error:", parseError.message);
      console.error("[RAG BG] Raw response (first 300 chars):", rawText.slice(0, 300));
      return null;
    }

    const embedding = data.embedding || data.embeddings?.[0];
    
    if (!embedding || !Array.isArray(embedding)) {
      console.error("[RAG BG] Invalid embedding format, got:", Object.keys(data).join(", "));
      return null;
    }

    console.log("[RAG BG] Embedding generated, dim:", embedding.length);
    return embedding;

  } catch (error) {
    console.error("[RAG BG] Embedding fetch error:", error.message);
    console.error("[RAG BG] Stack:", error.stack);
    return null;
  }
}

/**
 * Rate-limited embedding with queue
 */
async function queueEmbedding(text) {
  return new Promise((resolve) => {
    embeddingQueue.push({ text, resolve });
    processEmbeddingQueue();
  });
}

/**
 * Process embedding queue with rate limiting
 */
async function processEmbeddingQueue() {
  if (isEmbeddingInProgress || embeddingQueue.length === 0) {
    return;
  }

  isEmbeddingInProgress = true;

  while (embeddingQueue.length > 0) {
    const { text, resolve } = embeddingQueue.shift();
    const embedding = await embedText(text);
    resolve(embedding);
    
    // Rate limit between requests
    if (embeddingQueue.length > 0) {
      await new Promise((r) => setTimeout(r, CONFIG.EMBEDDING_RATE_LIMIT_MS));
    }
  }

  isEmbeddingInProgress = false;
}

// ============================================================================
// VECTOR SIMILARITY
// ============================================================================

/**
 * Cosine similarity between two vectors
 */
function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) {
    console.warn("[RAG BG] Invalid vectors for cosine similarity");
    return -1;
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  
  if (denominator === 0) {
    console.warn("[RAG BG] Zero norm in cosine similarity");
    return 0;
  }

  return dotProduct / denominator;
}

// ============================================================================
// RAG INDEX BUILDING
// ============================================================================

/**
 * Build RAG index from page text
 */
async function buildRAGIndex(text) {
  if (!text || text.trim().length === 0) {
    console.warn("[RAG BG] No text to index");
    vectorStore = [];
    return;
  }

  console.log("[RAG BG] Building RAG index...");
  vectorStore = [];

  const chunks = chunkText(text).slice(0, CONFIG.MAX_CHUNKS);
  console.log("[RAG BG] Processing", chunks.length, "chunks");

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    console.log(`[RAG BG] Embedding chunk ${i + 1}/${chunks.length}...`);
    
    const embedding = await queueEmbedding(chunk);
    
    if (embedding && Array.isArray(embedding) && embedding.length > 0) {
      vectorStore.push({
        text: chunk,
        embedding: embedding,
        chunkIndex: i
      });
      console.log(`[RAG BG] Chunk ${i + 1} added to store`);
    } else {
      console.warn(`[RAG BG] Failed to embed chunk ${i + 1}`);
    }
  }

  console.log("[RAG BG] RAG index built successfully with", vectorStore.length, "vectors");
}

// ============================================================================
// CONTEXT RETRIEVAL
// ============================================================================

/**
 * Retrieve relevant context chunks for a query
 */
function retrieveContext(queryEmbedding) {
  if (!queryEmbedding || vectorStore.length === 0) {
    console.log("[RAG BG] No context available");
    return "";
  }

  const scored = vectorStore
    .map((entry) => ({
      text: entry.text,
      score: cosineSimilarity(queryEmbedding, entry.embedding)
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, CONFIG.TOP_RESULTS);

  const context = scored
    .map((item, idx) => `[Chunk ${idx + 1} (score: ${item.score.toFixed(3)})]\n${item.text}`)
    .join("\n\n---\n\n");

  console.log("[RAG BG] Retrieved", scored.length, "context chunks");
  return context;
}

// ============================================================================
// GROQ LLM QUERY
// ============================================================================

/**
 * Query Groq API with context
 */
async function queryGroq(question, context) {
  const apiKey = await loadApiKey();
  
  if (!apiKey) {
    console.error("[RAG BG] No Groq API key configured");
    return "Error: Groq API key not configured. Please set it in extension settings.";
  }

  const systemPrompt = context
    ? `You are a helpful assistant. Use the provided context to answer questions accurately and concisely.\n\n=== CONTEXT ===\n${context}\n\n=== END CONTEXT ===`
    : "You are a helpful assistant.";

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: question }
  ];

  try {
    console.log("[RAG BG] Querying Groq...");

    const response = await fetch(CONFIG.GROQ_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: CONFIG.GROQ_MODEL,
        messages: messages,
        max_tokens: 1024,
        temperature: 0.7
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error("[RAG BG] Groq HTTP error:", response.status, errorText);
      return `Error: Groq API returned ${response.status}`;
    }

    const data = await response.json();
    const answer = data.choices?.[0]?.message?.content;

    if (!answer) {
      console.warn("[RAG BG] No content in Groq response");
      return "No response from Groq API";
    }

    console.log("[RAG BG] Groq response received");
    return answer;

  } catch (error) {
    console.error("[RAG BG] Groq fetch error:", error.message);
    return `Error: ${error.message}`;
  }
}

// ============================================================================
// MESSAGE HANDLING
// ============================================================================

/**
 * Main message listener for content script and popup
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("[RAG BG] Message received:", message.type);

  if (message.type === "PAGE_TEXT") {
    // Content script sends extracted page text
    latestPageText = message.text || "";
    console.log("[RAG BG] PAGE_TEXT received, length:", latestPageText.length, "from:", sender.url);
    
    buildRAGIndex(latestPageText)
      .then(() => {
        sendResponse({ success: true, indexed: vectorStore.length });
      })
      .catch((error) => {
        console.error("[RAG BG] Error building index:", error);
        sendResponse({ success: false, error: error.message });
      });

    // Return true to indicate async response
    return true;
  }

  if (message.type === "USER_QUESTION") {
    // Popup sends user question
    const question = message.question || "";
    console.log("[RAG BG] USER_QUESTION received:", question);

    handleUserQuestion(question)
      .then((answer) => {
        sendResponse({ success: true, answer });
      })
      .catch((error) => {
        console.error("[RAG BG] Error handling question:", error);
        sendResponse({ success: false, error: error.message });
      });

    // Return true to indicate async response
    return true;
  }

  if (message.type === "SET_API_KEY") {
    // Popup sets API key
    const key = message.key || "";
    console.log("[RAG BG] Setting API key...");

    saveApiKey(key)
      .then(() => {
        sendResponse({ success: true });
      })
      .catch((error) => {
        console.error("[RAG BG] Error saving API key:", error);
        sendResponse({ success: false, error: error.message });
      });

    return true;
  }

  if (message.type === "GET_STATUS") {
    // Get current RAG status
    sendResponse({
      success: true,
      status: {
        vectorStoreSize: vectorStore.length,
        pageTextLength: latestPageText.length,
        hasApiKey: !!GROQ_API_KEY,
        embeddingQueueLength: embeddingQueue.length
      }
    });
    return false;
  }
});

/**
 * Handle user question end-to-end
 */
async function handleUserQuestion(question) {
  if (!question || question.trim().length === 0) {
    return "Please ask a question.";
  }

  let context = "";

  // Retrieve context from vector store if available
  if (vectorStore.length > 0) {
    console.log("[RAG BG] Retrieving context for question...");
    const questionEmbedding = await queueEmbedding(question);

    if (questionEmbedding) {
      context = retrieveContext(questionEmbedding);
    } else {
      console.warn("[RAG BG] Could not embed question");
    }
  } else {
    console.log("[RAG BG] Vector store empty, answering without context");
  }

  // Query Groq
  return queryGroq(question, context);
}

// ============================================================================
// INITIALIZATION
// ============================================================================

console.log("[RAG BG] Service Worker initialized");
console.log("[RAG BG] Config:", {
  ollama_url: CONFIG.OLLAMA_URL,
  ollama_model: CONFIG.OLLAMA_MODEL,
  groq_url: CONFIG.GROQ_URL
});

// Load API key on startup
loadApiKey().then((key) => {
  if (key) {
    console.log("[RAG BG] Groq API key ready");
  } else {
    console.warn("[RAG BG] Groq API key not configured. Popup must set it first.");
  }
});