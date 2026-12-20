"""Phase-13 invariant audit: mutation-check INV-01..28 (contracts §8).

For each invariant: surgically break its enforcement, run the mapped test
file(s) via vitest, and record whether the tests FAIL (mutation caught).
The working file is restored via git checkout after every mutation.
"""
import json
import os
import subprocess
import sys

ROOT = r"C:\Users\Vibe\Desktop\ChatGLM"
NODE = r"C:\Users\Vibe\tools\node\node.exe"
os.chdir(ROOT)
env = dict(os.environ)
env["PATH"] = r"C:\Users\Vibe\tools\node;" + env["PATH"]

E = ErrorCode = None  # noqa: F841 (documentation only)

MUT = []


def m(inv, rel, old, new, globs):
    MUT.append({"inv": inv, "file": rel, "old": old, "new": new, "globs": globs})


# INV-01: canonical error contract; unhandled -> INTERNAL
m("INV-01", "src/server/app.ts",
  "res.status(500).json(errorBody(ErrorCode.INTERNAL, 'Internal server error'));",
  "res.status(500).json(errorBody(ErrorCode.NOT_FOUND, 'Not found'));",
  ["src/server/app.test.ts"])

# INV-02: unknown fields rejected (strictObject)
m("INV-02", "src/server/routes/conversations.ts",
  "const createSchema = z.strictObject({",
  "const createSchema = z.object({",
  ["src/server/app.test.ts", "src/server/integration.test.ts"])

# INV-03: explicit DTOs; internal fields never spread into responses
m("INV-03", "src/server/routes/health.ts",
  "    const body: HealthDTO = { status: 'ok', version: APP_VERSION };",
  "    const body: HealthDTO = { status: 'ok', version: APP_VERSION, cwd: process.cwd() };",
  ["src/server/app.test.ts"])

# INV-04: upstream provider bodies never reach the browser
m("INV-04", "src/server/providers/llamacpp.ts",
  "      throw new ProviderFailure('error', `Provider request failed (${res.status})`);",
  "      throw new ProviderFailure('error', await res.text().catch(() => ''));",
  ["src/server/generations.test.ts"])

# INV-05: exactly one terminal state (guarded finish)
m("INV-05", "src/server/generations/manager.ts",
  "      return gen !== undefined && !isTerminal(gen.state);",
  "      return gen !== undefined;",
  ["src/server/generations.test.ts"])

# INV-06: SSE disconnect never cancels a generation
m("INV-06", "src/server/generations/routes.ts",
  "      unsub();\n      releaseOnce();",
  "      deps.manager.cancelFor(ownerId, id);\n      unsub();\n      releaseOnce();",
  ["src/server/generations.test.ts"])

# INV-07: done emitted only after the canonical write settles
m("INV-07", "src/server/generations/manager.ts",
  "          .finally(emitDone);",
  "          ;\n          emitDone();",
  ["src/server/generations.test.ts"])

# INV-08: user message durable before 202
m("INV-08", "src/server/generations/routes.ts",
  "        await deps.store.appendUserMessage(userId, conversationId, {",
  "        void deps.store.appendUserMessage(userId, conversationId, {",
  ["src/server/integration.test.ts"])

# INV-09: formatVersion round-trips exactly
m("INV-09", "src/server/markdown/parser.ts",
  "  const expected = ['formatVersion', 'title', 'createdAt', 'updatedAt'];",
  "  const expected = ['title', 'createdAt', 'updatedAt'];",
  ["src/server/markdown/markdown.test.ts"])

# INV-10: malformed conversations never modified
m("INV-10", "src/server/storage/conversations.ts",
  "        throw new AppError(ErrorCode.NOT_FOUND, 'Conversation not found');\n      }\n      const doc = r.doc;\n      doc.title = title;",
  "        throw new AppError(ErrorCode.NOT_FOUND, 'Conversation not found');\n      }\n      const doc = r.doc;\n      doc.title = title;\n      doc.updatedAt = nowIso();",
  ["src/server/storage/store.test.ts"])

# INV-11: the index is derived; deleting it loses nothing
m("INV-11", "src/server/storage/conversations.ts",
  "    await this.rebuildIndexIfStale(userId);\n    const entries = await this.readIndex(userId);",
  "    const entries = await this.readIndex(userId);",
  ["src/server/storage/store.test.ts"])

# INV-12: no request-controlled paths; every resolved path stays inside DATA_DIR
m("INV-12", "src/server/storage/paths.ts",
  "  inside(...segments: string[]): string {\n    const abs = resolve(this.root, ...segments);\n    const rel = relPath(this.root, abs);\n    if (rel === '') return this.root;\n    if (rel.startsWith('..') || resolve(abs) === dirname(this.root)) {\n      throw new PathError('path escapes DATA_DIR');\n    }\n    // Belt and braces: the resolved path must be the root or a descendant.\n    if (abs !== this.root && !abs.startsWith(this.root + sep)) {\n      throw new PathError('path escapes DATA_DIR');\n    }\n    return abs;\n  }",
  "  inside(...segments: string[]): string {\n    return resolve(this.root, ...segments);\n  }",
  ["src/server/storage/store.test.ts"])

# INV-13: at most one non-terminal generation per conversation
m("INV-13", "src/server/generations/routes.ts",
  "        if (deps.manager.hasActiveGeneration(conversationId)) {\n          throw new AppError(\n            ErrorCode.GENERATION_IN_PROGRESS,",
  "        if (false) {\n          throw new AppError(\n            ErrorCode.GENERATION_IN_PROGRESS,",
  ["src/server/integration.test.ts"])

# INV-14: identity from server-side state only
m("INV-14", "src/server/app.ts",
  "  const userIdFor = options.userId ?? (() => '00000000-0000-0000-0000-000000000000');",
  "  const userIdFor = options.userId ?? (() => '11111111-1111-4111-8111-111111111111');",
  ["src/server/auth.test.ts", "src/server/storage/store.test.ts"])

# INV-15: cross-user access -> 404
m("INV-15", "src/server/generations/manager.ts",
  "  snapshotFor(ownerId: string, id: string): GenerationSnapshotDTO | null {\n    const gen = this.generations.get(id);\n    if (!gen || gen.ownerId !== ownerId) return null;\n    return this.snapshot(id);\n  }",
  "  snapshotFor(ownerId: string, id: string): GenerationSnapshotDTO | null {\n    const gen = this.generations.get(id);\n    if (!gen) return null;\n    return this.snapshot(id);\n  }",
  ["src/server/auth.test.ts"])

# INV-16: CSRF token on state-changing routes
m("INV-16", "src/server/auth/middleware.ts",
  "  if (typeof provided !== 'string' || provided.length === 0 || provided !== req.auth.csrfToken) {",
  "  if (provided === '__never__') {",
  ["src/server/auth.test.ts"])

# INV-17: privilege reduction revokes sessions
m("INV-17", "src/server/auth/routes.ts",
  "        await deps.sessions.revokeAllForUser(fresh.id, req.auth.sessionTokenHash);",
  "        // revoke dropped (MUTANT INV-17)",
  ["src/server/auth.test.ts"])

# INV-18: only a validated (providerId, modelId) reaches the provider
m("INV-18", "src/server/providers/registry.ts",
  "    if (e.lastSuccessAt === null || this.isStale(e)) {\n      await this.refresh(providerId);\n      models = e.models;\n    }",
  "    let models = e.models;",
  ["src/server/providers.test.ts"])

# INV-19: SSRF validation on every provider request
m("INV-19", "src/server/providers/ssrf.ts",
  "export function isAddressAllowed(ip: string, policy: ProviderUrlPolicy): boolean {\n  if (V4_LINK_LOCAL(ip) || V4_CGNAT(ip)) return false;",
  "export function isAddressAllowed(ip: string, policy: ProviderUrlPolicy): boolean {\n  return true;",
  ["src/server/providers.test.ts"])

# INV-20: SSE replay never silently skips; resync on gap
m("INV-20", "src/server/generations/manager.ts",
  "    if (lastEventId > gen.seq) return { events: [], resync: true };",
  "    if (false) return { events: [], resync: true };",
  ["src/server/streaming.test.ts"])

# INV-21: restart finalizes non-terminal generations
m("INV-21", "src/server/index.ts",
  "  const interrupted = await checkpoints.finalizeInterrupted(store, logger);",
  "  const interrupted = null; // MUTANT INV-21",
  ["src/server/streaming.test.ts"])

# INV-22: rendered Markdown never executes script/HTML
m("INV-22", "src/client/Markdown.tsx",
  "    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return '';",
  "    return url;",
  ["src/client/markdown.test.tsx"])

# INV-23: stale response never overwrites newer client state
m("INV-23", "src/client/resource.ts",
  "        if ((generations.get(path) ?? 0) !== gen) return; // superseded: no write",
  "        // superseded check dropped (MUTANT INV-23)",
  ["src/client/state-loading.test.tsx"])

# INV-24: admin auth enforced server-side
m("INV-24", "src/server/app.ts",
  "        requireAdmin,",
  "        // requireAdmin dropped (MUTANT INV-24)",
  ["src/server/admin.test.ts"])

# INV-25: secrets are write-only
m("INV-25", "src/server/routes/admin.ts",
  "        hasApiKey: body.apiKey !== undefined,",
  "        hasApiKey: true, bodyKey: body.apiKey ?? 'LEAK',",
  ["src/server/admin.test.ts"])

# INV-26: always at least one active admin
m("INV-26", "src/server/routes/admin.ts",
  "        const admins = await deps.users.countActiveAdmins();\n        if (admins <= 1) {\n          throw new AppError(\n            ErrorCode.LAST_ADMIN,\n            'This is the last active admin; the change is refused (LAST_ADMIN, INV-26)',\n          );\n        }",
  "        // last-admin guard dropped (MUTANT INV-26)",
  ["src/server/admin.test.ts"])

# INV-27: SVG+HTML never stored
m("INV-27", "src/server/attachments/sniff.ts",
  "  ['svg', 'image/svg+xml'],",
  "  // svg dropped (MUTANT INV-27)",
  ["src/server/attachments/sniff.test.ts", "src/server/attachments/store.test.ts"])

# INV-28: attachment paths never derive from the uploaded filename
m("INV-28", "src/server/attachments/store.ts",
  "    return join(this.paths.attachmentDir(userId, id), 'blob');",
  "    return join(this.paths.attachmentDir(userId, id), meta.filename.replace(/[/\\\\]/g, '_'), 'blob');",
  ["src/server/attachments/store.test.ts"])

# INV-29: auth endpoints are rate-limited
m("INV-29", "src/server/auth/routes.ts",
  "      const ipHit = deps.loginLimiter.hit(ipKey);\n      if (!ipHit.allowed) {\n        throw withRetryAfter(",
  "      if (false) {\n        throw withRetryAfter(",
  ["src/server/auth.test.ts"])

# INV-30: focus is managed on route/overlay changes
m("INV-30", "src/client/App.tsx",
  "                    onClick={() => {\n                      setSidebarMode('expanded');\n                      requestAnimationFrame(() => focusFirstNav());\n                    }}",
  "                    onClick={() => {\n                      setSidebarMode('expanded');\n                    }}",
  ["src/client/focus.test.tsx"])


results = []
for mut in MUT:
    path = os.path.join(ROOT, mut["file"])
    with open(path, encoding="utf8") as fh:
        s = fh.read()
    if mut["old"] not in s:
        results.append({**mut, "caught": None, "note": "anchor missing"})
        continue
    with open(path, "w", encoding="utf8", newline="") as fh:
        fh.write(s.replace(mut["old"], mut["new"], 1))
    try:
        r = subprocess.run(
            ["npx.cmd", "vitest", "run", *mut["globs"], "--silent"],
            capture_output=True, text=True, timeout=600, cwd=ROOT, env=env,
        )
        caught = r.returncode != 0
        results.append({**mut, "caught": caught})
    except subprocess.TimeoutExpired:
        results.append({**mut, "caught": None, "note": "vitest timeout"})
    finally:
        subprocess.run(["git", "checkout", "-q", "--", mut["file"]], cwd=ROOT)

with open(os.path.join(ROOT, ".Phases", "phase-13-audit.json"), "w", encoding="utf8") as fh:
    json.dump(results, fh, indent=1)
bad = [r["inv"] for r in results if r.get("caught") is not True]
print("AUDIT:", len(MUT), "mutations;", "unclean:", bad if bad else "none")
