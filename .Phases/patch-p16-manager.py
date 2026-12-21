import io

p = 'src/server/generations/manager.ts'
s = io.open(p, encoding='utf-8').read()
W = lambda: io.open(p, 'w', encoding='utf-8', newline='\n').write(s)

# 1. The event union gains 'tool'; the record gains the tool activity.
old = """  event: 'start' | 'delta' | 'done' | 'resync';"""
new = """  event: 'start' | 'delta' | 'done' | 'resync' | 'tool';"""
assert old in s, 'event-union'
s = s.replace(old, new); W()

# 2. The GenerationRecord gains the tool activity list.
old = """  ring: GenerationEvent[];
  lastCheckpointAt: number;"""
new = """  ring: GenerationEvent[];
  /** Phase 16: tool activity, surfaced in the transcript and persisted as
   * the response's Sources footer (never a canonical-format change). */
  toolCalls: Array<{ name: string; arguments: string; summary: string }>;
  lastCheckpointAt: number;"""
assert old in s, 'record'
s = s.replace(old, new); W()

# 3. The record's initialization site: find `ring: []` in the create path.
import re
m = re.search(r"(ring: \[\],)", s)
assert m, 'ring-init'
s = s.replace(m.group(1), 'toolCalls: [],\n      ring: [],', 1)
W()

# 4. The run(): a bounded tool loop. The provider may emit toolCall chunks;
#    the manager executes web_search, emits a 'tool' event, appends the tool
#    messages, and re-streams (max 3 rounds). The final content gains the
#    Sources footer.
old = """  private async run(gen: GenerationRecord, messages: ProviderChatMessage[]): Promise<void> {
    const timer = setTimeout(() => {
      if (!isTerminal(gen.state)) {
        gen.timedOut = true;
        gen.abort.abort();
      }
    }, this.opts.timeoutMs);

    try {
      // pending → streaming (guarded; a cancel before start wins).
      if (this.transitionStreaming(gen)) {
        await gen.provider.streamChat({
          model: gen.model,
          messages,
          signal: gen.abort.signal,
          onChunk: (chunk) => {"""
new = """  private async run(gen: GenerationRecord, messages: ProviderChatMessage[]): Promise<void> {
    const timer = setTimeout(() => {
      if (!isTerminal(gen.state)) {
        gen.timedOut = true;
        gen.abort.abort();
      }
    }, this.opts.timeoutMs);

    try {
      // pending → streaming (guarded; a cancel before start wins).
      if (this.transitionStreaming(gen)) {
        // Phase 16: the tool loop. The model may call web_search; the
        // manager executes it, surfaces the activity, and re-streams.
        const working = [...messages];
        for (let round = 0; round < 3; round += 1) {
          const calls: Array<{ id: string; name: string; arguments: string }> = [];
          await gen.provider.streamChat({
            model: gen.model,
            messages: working,
            signal: gen.abort.signal,
            tools: this.opts.tools,
            onChunk: (chunk) => {
              if (chunk.toolCall !== undefined) {
                calls.push(chunk.toolCall);
                return;
              }"""
assert old in s, 'run-head'
s = s.replace(old, new); W()
print('run-head ok (part 1/2)')
