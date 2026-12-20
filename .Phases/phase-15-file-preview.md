# Phase 15 — File Preview

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Inline preview for attachments in the transcript. Images render inline. Text/code files show a collapsible preview. Other types show a download link. No modal, no new route — preview lives inside the message bubble.

## In scope

### Image preview
- Images (PNG, JPEG, WebP, GIF) render inline in the message, max-height constrained
- Click opens the existing media viewer (already built)
- Lazy load: `loading="lazy"` on all image tags

### Text/code preview
- Text files (`.txt`, `.md`, `.json`, `.csv`, `.log`) and code files (`.ts`, `.js`, `.py`, `.go`, `.rs`, etc.) show first N lines in a collapsible `<details>` block
- Syntax highlighting for code files using the existing code block renderer
- "Show more" expands to full content (fetched on demand, not preloaded)
- Line count and file size shown in the summary

### Other file types
- PDF, documents, archives: icon + filename + size + download button
- No preview attempt — just metadata and download

### Attachment metadata
- All attachments show: file type icon, filename, size
- Images additionally show dimensions
- All metadata uses existing format helpers — no new formatting logic

## Out of scope
- Editing files
- Video/audio playback
- PDF rendering
- Archive extraction

## Required tests
- Image renders inline with correct aspect ratio
- Text file preview shows correct line count
- Code file gets syntax highlighting
- Large text file truncates at N lines with "Show more"
- Non-previewable types show download button only
- Missing file shows error state, not broken image

## Acceptance
All gates pass. `ARCHITECTURE.md` updated with preview rendering pipeline.

Commit: `feat(phase-15): inline file preview for attachments`
Tag: `phase-15`

Deliver the phase report and **STOP**.
