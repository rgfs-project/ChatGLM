import io

p = 'src/server/index.ts'
s = io.open(p, encoding='utf-8').read()

# The heredoc turned \n escapes into real newlines inside the SINGLE-QUOTED
# strings (invalid). The backtick template is fine. Fix the joins.
broken = """      const pageText = pages.map((p) => `Content of ${p.url}:
${p.text}`).join('

');
      return `${lines.join('
')}

${pageText}`;"""
fixed = """      const pageText = pages.map((p) => `Content of ${p.url}:\\n${p.text}`).join('\\n\\n');
      return `${lines.join('\\n')}\\n\\n${pageText}`;"""
assert broken in s, 'broken block'
s = s.replace(broken, fixed)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('index escapes restored')
