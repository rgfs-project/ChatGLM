import io

p = 'src/server/providers/llamacpp.ts'
s = io.open(p, encoding='utf-8').read()

# 1. The payload carries the tools when provided.
old = """    const payload = {
      model: opts.model,
      messages: opts.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
    };"""
new = """    const payload: Record<string, unknown> = {
      model: opts.model,
      messages: opts.messages.map((m) => {
        if (m.role === 'tool') return { role: m.role, content: m.content, tool_call_id: m.toolCallId };
        return { role: m.role, content: m.content };
      }),
      stream: true,
    };
    if (opts.tools !== undefined && opts.tools.length > 0) {
      payload.tools = opts.tools;
      payload.tool_choice = 'auto';
    }"""
assert old in s, 'payload'
s = s.replace(old, new)

# 2. The delta parser: accumulate tool_calls; on finish_reason tool_calls,
#    emit the complete call(s) and stop this stream round.
old = """        let chunk: {
          choices?: {
            delta?: { content?: unknown; reasoning_content?: unknown };
            finish_reason?: unknown;
          }[];
        } | null = null;
        try {
          chunk = JSON.parse(data);
        } catch {
          throw new ProviderFailure('error', 'Provider returned an invalid streaming chunk');
        }
        const choice = chunk?.choices?.[0];
        if (!choice) continue;
        const content = choice.delta?.content;
        const reasoning = choice.delta?.reasoning_content;
        if (typeof content === 'string' && content.length > 0) {
          opts.onChunk({ content });
        }
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          opts.onChunk({ reasoning });
        }
      }
    }
    // Stream ended without [DONE]; treat as complete (some builds omit it).
  }"""
new = """        let chunk: {
          choices?: {
            delta?: {
              content?: unknown;
              reasoning_content?: unknown;
              tool_calls?: {
                index?: number;
                id?: unknown;
                function?: { name?: unknown; arguments?: unknown };
              }[];
            };
            finish_reason?: unknown;
          }[];
        } | null = null;
        try {
          chunk = JSON.parse(data);
        } catch {
          throw new ProviderFailure('error', 'Provider returned an invalid streaming chunk');
        }
        const choice = chunk?.choices?.[0];
        if (!choice) continue;
        const content = choice.delta?.content;
        const reasoning = choice.delta?.reasoning_content;
        if (typeof content === 'string' && content.length > 0) {
          opts.onChunk({ content });
        }
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          opts.onChunk({ reasoning });
        }
        const calls = choice.delta?.tool_calls;
        if (Array.isArray(calls)) {
          for (const c of calls) {
            const slot = typeof c.index === 'number' ? c.index : 0;
            const acc = (accumulated[slot] ??= {
              id: '',
              name: '',
              arguments: '',
            });
            if (typeof c.id === 'string') acc.id += c.id;
            if (typeof c.function?.name === 'string') acc.name += c.function.name;
            if (typeof c.function?.arguments === 'string') acc.arguments += c.function.arguments;
          }
        }
        if (choice.finish_reason === 'tool_calls') {
          for (const acc of Object.values(accumulated)) {
            if (acc.id !== '' && acc.name !== '') {
              opts.onChunk({ toolCall: { id: acc.id, name: acc.name, arguments: acc.arguments } });
            }
          }
          return; // this stream round ends; the caller loops with the results
        }
      }
    }
    // Stream ended without [DONE]; treat as complete (some builds omit it).
  }"""
assert old in s, 'parser'
s = s.replace(old, new)

# 3. Accumulator declaration at the top of streamChat
old = """    // OpenAI-compatible SSE stream: `data: {...}` lines, terminated by `data: [DONE]`.
    const decoder = new TextDecoder();
    let buffer = '';"""
new = """    // OpenAI-compatible SSE stream: `data: {...}` lines, terminated by `data: [DONE]`.
    const decoder = new TextDecoder();
    let buffer = '';
    const accumulated: Record<number, { id: string; name: string; arguments: string }> = {};"""
assert old in s, 'acc'
s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('provider ok')
