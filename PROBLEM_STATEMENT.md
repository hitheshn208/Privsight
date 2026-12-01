# PrivSight: Problem Statement

## Privacy-Preserving AI Browser Agent

### Background

AI assistants are now connected to web browsers so they can act on a user's behalf: read a page, fill a form, click through a checkout, compare products, summarize an inbox. To do this, most browser agents send the whole page to a cloud LLM. That means the raw DOM text, a full screenshot, or both.

That page often holds far more than the task needs:

- names, email addresses, phone numbers and home addresses
- passwords, one-time codes and session details
- credit card, bank account and government ID numbers
- faces in photos, QR codes and other personal content in images

So the user gives up control over what leaves the machine. A request as simple as "summarize this page" can send their whole inbox, profile or payment details to a third-party model provider.

### Problem

Build a browser agent that can complete real tasks on real websites **without sending the user's sensitive data to the AI model**.

The agent must decide what to do from a version of the page that has been cleaned **locally, inside the browser**. It must still act on the real page so the task gets done.

### Requirements

1. **Local detection.** Find sensitive content on the page before anything leaves the browser:
   - structured identifiers (emails, phone numbers, card numbers, IDs, passwords, codes)
   - person names, using an on-device NER model
   - faces and QR codes in screenshots
2. **Redaction before transmission.** Replace sensitive values with safe placeholders in both the page text and the screenshots sent to the LLM. The model never sees the original values.
3. **Task execution.** A backend agent plans the task, chooses actions (click, type, navigate, read) and replans when a step fails. It works only on the redacted view. The extension maps placeholders back to real values when it acts on the page.
4. **User control and transparency.** The user can see what was detected, what was removed and what was sent. The extension keeps a local log of every request, response and redacted screenshot. It never uploads that log.
5. **Provider independence.** Support more than one LLM provider (OpenAI, Mistral, DeepSeek, Ollama) through one OpenAI-compatible interface. A fully local model must also be an option.
6. **Usable performance.** Detection and redaction must run quickly enough on a normal laptop, with no GPU, for the agent to feel interactive.

### Constraints

- Ships as a Chrome extension on Manifest V3: side panel, service worker, content scripts and an offscreen document.
- All PII detection models run on the device (ONNX / WASM). No page content is sent to a remote service for detection.
- The backend is a FastAPI WebSocket service with LangGraph for agent orchestration and Redis for session state.

### Success criteria

- Every sensitive item the extension detects on a page is masked before any LLM call.
- The agent completes common multi-step web tasks (forms, search, navigation, reading) using only redacted input.
- The user can check, for each step, exactly what data left the browser.

### Who it is for

Anyone who wants an AI agent's help on the web without giving the model their personal data. This includes privacy-conscious individuals, and teams that handle customer, financial or health data and cannot paste it into cloud AI tools.
