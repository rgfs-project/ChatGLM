import io

p = 'src/server/generations/manager.ts'
s = io.open(p, encoding='utf-8').read()
W = lambda: io.open(p, 'w', encoding='utf-8', newline='\n').write(s)

# Close the tool loop: after each stream round, execute any tool calls and
# re-stream; otherwise complete. The old tail (single stream + finish) is
# replaced wholesale.
old = """            if (Object.keys(data).length > 0) this.emit(gen, 'delta', data);
            // Checkpoint cadence: at most one write per interval — never
            // one write per token (Phase 6).
            this.maybeCheckpoint(gen);
          },
        });
      }
      // Stream ended without error → completed (unless cancelled meanwhile).
      this.finish(gen, 'completed');
    } catch (err) {"""
new = """            if (Object.keys(data).length > 0) this.emit(gen, 'delta', data);
            // Checkpoint cadence: at most one write per interval — never
            // one write per token (Phase 6).
            this.maybeCheckpoint(gen);
            },
          });
          if (calls.length === 0) break; // a plain answer: done streaming
          for (const call of calls) {
            const summary = await this.opts.executeTool?.(call.name, call.arguments);
            const detail = summary ?? `tool ${call.name} unavailable`;
            gen.toolCalls.push({ name: call.name, arguments: call.arguments, summary: detail });
            this.emit(gen, 'tool', { name: call.name, arguments: call.arguments, summary: detail });
            working.push({
              role: 'assistant',
              content: '',
              toolCallId: call.id,
            });
            working.push({
              role: 'tool',
              content: detail,
              toolCallId: call.id,
            });
          }
        }
        // The loop ended with content (or the round budget ran out): a
        // grounded answer carries the sources footer (the persisted record
        // of what the model read — no canonical-format change).
        if (gen.toolCalls.length > 0 && gen.content.length > 0) {
          const sources = gen.toolCalls
            .flatMap((t) => t.summary.split('\\n'))
            .filter((l) => l.startsWith('- ['))
            .join('\\n');
          if (sources !== '') {
            const footer = `\\n\\nSources:\\n${sources}`;
            gen.content += footer;
            this.emit(gen, 'delta', { content: footer });
          }
        }
      }
      // Stream ended without error → completed (unless cancelled meanwhile).
      this.finish(gen, 'completed');
    } catch (err) {"""
assert old in s, 'run-tail'
s = s.replace(old, new); W()

print('run-tail ok')
