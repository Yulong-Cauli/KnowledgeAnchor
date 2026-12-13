// Claim Markdown frontmatter and body parsing for desktop and mobile.
function splitFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) return null;
  return lines.slice(1, end);
}

function tokenize(lines) {
  const tokens = [];
  lines.forEach((raw, index) => {
    if (!raw.trim() || raw.trim().startsWith('#')) return;
    const indent = raw.match(/^ */)[0].length;
    tokens.push({ indent, text: raw.trim(), line: index + 2 });
  });
  return tokens;
}

export function splitKeyValue(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === ':' && !inSingle && !inDouble) {
      return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
    }
  }
  return null;
}

function splitInline(text) {
  const parts = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (const ch of text) {
    if (ch === '"' && !inSingle) inDouble = !inSingle;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    if (ch === ',' && !inSingle && !inDouble) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function unquote(text) {
  const quote = text[0];
  let value = text.slice(1, -1);
  value = value.replaceAll(`\\${quote}`, quote);
  value = value.replaceAll('\\\\', '\\');
  return value;
}

function parseScalar(text) {
  const value = text.trim();
  if (!value || value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    return inner ? splitInline(inner).map(parseScalar) : [];
  }
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return unquote(value);
  }
  return value;
}

function parseMap(tokens, start, indent) {
  const obj = {};
  let i = start;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token.indent < indent) break;
    if (token.indent > indent) throw new Error(`unexpected indentation at line ${token.line}`);
    if (token.text.startsWith('- ')) break;
    const pair = splitKeyValue(token.text);
    if (!pair) throw new Error(`expected "key: value" at line ${token.line}`);
    const [key, rawValue] = pair;
    if (rawValue !== '') {
      obj[key] = parseScalar(rawValue);
      i += 1;
      continue;
    }
    if (i + 1 < tokens.length && tokens[i + 1].indent > indent) {
      const [child, next] = parseNode(tokens, i + 1, tokens[i + 1].indent);
      obj[key] = child;
      i = next;
    } else {
      obj[key] = null;
      i += 1;
    }
  }
  return [obj, i];
}

function parseArray(tokens, start, indent) {
  const arr = [];
  let i = start;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token.indent < indent) break;
    if (token.indent !== indent || !token.text.startsWith('-')) break;
    const content = token.text.slice(1).trim();
    if (!content) {
      if (i + 1 < tokens.length && tokens[i + 1].indent > indent) {
        const [child, next] = parseNode(tokens, i + 1, tokens[i + 1].indent);
        arr.push(child);
        i = next;
      } else {
        arr.push(null);
        i += 1;
      }
      continue;
    }
    const isMapItem = /^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(content);
    if (!isMapItem) {
      arr.push(parseScalar(content));
      i += 1;
      continue;
    }
    const pair = splitKeyValue(content);
    if (!pair) throw new Error(`expected "key: value" at line ${token.line}`);
    const obj = {};
    obj[pair[0]] = pair[1] === '' ? null : parseScalar(pair[1]);
    i += 1;
    if (i < tokens.length && tokens[i].indent > indent) {
      const childIndent = tokens[i].indent;
      while (i < tokens.length && tokens[i].indent === childIndent) {
        if (tokens[i].text.startsWith('-')) {
          throw new Error(`nested arrays are not supported at line ${tokens[i].line}`);
        }
        const childPair = splitKeyValue(tokens[i].text);
        if (!childPair) throw new Error(`expected "key: value" at line ${tokens[i].line}`);
        const [key, rawValue] = childPair;
        if (rawValue !== '') {
          obj[key] = parseScalar(rawValue);
          i += 1;
        } else if (i + 1 < tokens.length && tokens[i + 1].indent > childIndent) {
          const [child, next] = parseNode(tokens, i + 1, tokens[i + 1].indent);
          obj[key] = child;
          i = next;
        } else {
          obj[key] = null;
          i += 1;
        }
      }
    }
    arr.push(obj);
  }
  return [arr, i];
}

function parseNode(tokens, start, indent) {
  if (start >= tokens.length) return [null, start];
  return tokens[start].text.startsWith('- ') ? parseArray(tokens, start, indent) : parseMap(tokens, start, indent);
}

export function parseFrontmatter(text) {
  const lines = splitFrontmatter(text);
  if (!lines) throw new Error('missing YAML frontmatter');
  const tokens = tokenize(lines);
  if (tokens.length === 0) throw new Error('empty frontmatter');
  if (tokens[0].indent !== 0) throw new Error('frontmatter must start at column 0');
  const [value, next] = parseNode(tokens, 0, 0);
  if (next !== tokens.length) throw new Error(`unparsed frontmatter at line ${tokens[next].line}`);
  return value;
}

export function splitBody(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return '';
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) return '';
  return lines.slice(end + 1).join('\n').trim();
}

// -------------------------------------------------- detailed parse (raw) --
