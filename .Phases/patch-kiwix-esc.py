import io

p = 'src/server/index.ts'
s = io.open(p, encoding='utf-8').read()

# The heredoc turned \n escapes into real newlines inside the SINGLE-QUOTED
# strings in the kiwix executor. The backticks are fine. Restore.
broken = """        const lines = results.map((r) => `- [${r.title}](${r.url}) — ${r.snippet}`);
        const contents = await Promise.all(
          results.slice(0, 3).map(async (r) => {
            try {
              const text = await fetchKiwixArticle(r.url, kiwixConfig);
              return `Content of ${r.url}:
${text}`;
            } catch {
              return '';
            }
          }),
        );
        return `${lines.join('
')}

${contents.filter(Boolean).join('

')}`;"""
fixed = """        const lines = results.map((r) => `- [${r.title}](${r.url}) — ${r.snippet}`);
        const contents = await Promise.all(
          results.slice(0, 3).map(async (r) => {
            try {
              const text = await fetchKiwixArticle(r.url, kiwixConfig);
              return `Content of ${r.url}:\\n${text}`;
            } catch {
              return '';
            }
          }),
        );
        return `${lines.join('\\n')}\\n\\n${contents.filter(Boolean).join('\\n\\n')}`;"""
assert broken in s, 'block'
s = s.replace(broken, fixed)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('escapes restored')
