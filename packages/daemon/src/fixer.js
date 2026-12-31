// 一键修复：把一条审查意见交给 LLM 生成「精确替换编辑」，校验通过后由调用方落盘并复检。
// 设计原则：只做最小替换，原文本必须能精确定位，任何一处对不上就整批放弃，绝不盲改。
import fs from 'node:fs';
import path from 'node:path';

/** 送进模型的文件上限：超长文件只送意见附近窗口 */
const MAX_PROMPT_FILE_CHARS = 24000;
/** 意见附近窗口半径（行） */
const SNIPPET_RADIUS = 40;

const FIX_SYSTEM_PROMPT = `你是一位精准的代码修复工程师。你会收到一条静态审查意见，以及对应文件内容。
请只修改与该意见直接相关的最小范围，禁止顺手重构、改格式或改无关代码。
输出严格 JSON，不要输出 JSON 以外的任何字符，格式：
{"edits":[{"line": 起始行号(1-based 的整数), "oldText": "文件中原样存在的待替换文本（包含必要缩进）", "newText": "替换后的文本"}],"note": "一句话说明改法"}
要求：
1. oldText 必须是文件里逐字存在的内容，能唯一定位；不要省略、不要改写缩进。
2. 同一处只给一条 edit；多条 edit 不得互相重叠。
3. 若该意见属于误报或不需改动，输出 {"edits":[],"note":"理由"}。
4. 不要输出 diff 标记，不要用 markdown 代码块包裹。`;

/** 支持完整 id 或唯一前缀；找不到/不唯一都抛错 */
export function findFinding(store, idOrPrefix) {
  const key = String(idOrPrefix || '').trim();
  if (!key) throw new Error('id 必填');
  const all = store.listFindings({});
  const exact = all.find((f) => f.id === key);
  if (exact) return exact;
  const hits = all.filter((f) => String(f.id || '').startsWith(key));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`找不到审查意见：${key}`);
  throw new Error(`id 前缀 ${key} 命中 ${hits.length} 条，请写更长前缀：${hits.map((f) => f.id).join(', ')}`);
}

/** 取意见对应的文件内容与行号窗口，供模型精确定位 */
export function readTarget(fileContent, line) {
  const text = String(fileContent ?? '');
  const lines = text.split('\n');
  const ln = Number(line);
  if (!Number.isFinite(ln) || ln <= 0 || lines.length === 0) {
    return { text: text.slice(0, MAX_PROMPT_FILE_CHARS), snippet: null, startLine: 1 };
  }
  const start = Math.max(1, ln - SNIPPET_RADIUS);
  const end = Math.min(lines.length, ln + SNIPPET_RADIUS);
  const snippet = lines
    .slice(start - 1, end)
    .map((content, idx) => `${start + idx}: ${content}`)
    .join('\n');
  const full = text.length <= MAX_PROMPT_FILE_CHARS ? text : null;
  return { text: full, snippet, startLine: start, totalLines: lines.length };
}

export function buildFixPrompt(finding, target) {
  const start = finding.lineStart ?? finding.line;
  const end = finding.lineEnd ?? finding.line;
  const span = start && end && end !== start ? `${start}-${end}` : start ?? '未给出';
  const parts = [
    `文件：${finding.file}`,
    `意见行号：${span}`,
    `级别：${finding.severity}`,
    `类别：${finding.category || 'logic'}`,
    `问题：${finding.message}`,
    `建议：${finding.suggestion || '(无)'}`,
  ];
  // 证据链只在有内容时才拼进来：旧数据没有这些字段，强行写「证据：(无)」只会稀释指令
  if (finding.evidence) parts.push(`证据：${finding.evidence}`);
  if (finding.impact) parts.push(`影响：${finding.impact}`);
  if (finding.reproduction) parts.push(`复现：${finding.reproduction}`);
  parts.push('');
  if (target.snippet) {
    parts.push(`行号窗口（行号: 内容）：`, '```', target.snippet, '```');
  }
  if (target.text) {
    parts.push('完整文件：', '```', target.text, '```');
  }
  return parts.join('\n');
}

/** 解析模型输出为 edits；无法解析返回 null */
export function parseFixEdits(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  const edits = Array.isArray(parsed?.edits) ? parsed.edits : [];
  const normalized = edits.map((e) => ({
    line: Number.isFinite(Number(e?.line)) ? Number(e.line) : null,
    oldText: typeof e?.oldText === 'string' ? e.oldText : '',
    newText: typeof e?.newText === 'string' ? e.newText : '',
  }));
  return { edits: normalized, note: typeof parsed?.note === 'string' ? parsed.note : '' };
}

/** 模型常把「行号: 」前缀照抄进 oldText，这里剥掉 */
function stripLineNumber(text) {
  const lines = String(text).split(/\r?\n/);
  if (!lines.every((l) => /^\s*\d+:\s?/.test(l))) return null;
  return lines.map((l) => l.replace(/^\s*\d+:\s?/, '')).join('\n');
}

/** 候选片段按目标文件换行风格归一，避免 CRLF 文件匹配 LF 片段必然失败 */
function adaptNewline(sample, value) {
  const target = String(value);
  return String(sample).includes('\r\n') ? target.replace(/\r?\n/g, '\r\n') : target.replace(/\r\n/g, '\n');
}

function locateUnique(text, needle) {
  if (!needle) return null;
  const count = text.split(needle).length - 1;
  if (count === 1) return { start: text.indexOf(needle), len: needle.length };
  if (count > 1) return { count };
  return null;
}

/** 删除整行时把行尾换行一起纳入替换范围，避免留下空行 */
function resolveRange(text, hit, deleting) {
  const start = hit.start;
  const end = hit.end !== undefined ? hit.end : start + (hit.len || 0);
  if (!deleting) return { start, end };
  if (text.startsWith('\r\n', end)) return { start, end: end + 2 };
  if (text[end] === '\n') return { start, end: end + 1 };
  if (start >= 2 && text.slice(start - 2, start) === '\r\n') return { start: start - 2, end };
  if (start >= 1 && text[start - 1] === '\n') return { start: start - 1, end };
  return { start, end };
}

/** 单行容错：忽略缩进差异找唯一行，替换时沿用原行缩进 */
function locateLooseLine(text, rawNeedle) {
  const want = String(rawNeedle).trim();
  if (!want || String(rawNeedle).includes('\n')) return null;
  const lines = text.split('\n');
  const hits = [];
  lines.forEach((line, idx) => {
    if (line.trim() === want) hits.push(idx);
  });
  if (hits.length !== 1) return hits.length > 1 ? { count: hits.length } : null;
  const idx = hits[0];
  const start = lines.slice(0, idx).reduce((acc, l) => acc + l.length + 1, 0);
  return { start, end: start + lines[idx].length, indent: /^[ \t]*/.exec(lines[idx])[0] };
}

/**
 * 应用编辑：任一编辑无法唯一定位或产生空内容改动即整批放弃，返回 { text: null, rejected }。
 * 匹配顺序：原样唯一 → 剥掉行号前缀 → 换行风格归一 → 单行忽略缩进（沿用原缩进）。
 */
export function applyEdits(content, edits) {
  const source = String(content ?? '');
  const applied = [];
  const rejected = [];
  let text = source;

  for (const e of Array.isArray(edits) ? edits : []) {
    const oldRaw = String(e?.oldText ?? '');
    const newRaw = String(e?.newText ?? '');
    if (!oldRaw.trim()) {
      rejected.push({ edit: e, reason: 'oldText 为空' });
      continue;
    }
    // 模型用空 newText 表示整行删除：允许，但要连行尾换行一起删，避免留下空行
    const deleting = !newRaw.trim() && !oldRaw.includes('\n');

    const stripped = stripLineNumber(oldRaw) || oldRaw;
    // 每层候选都补一份按目标换行风格归一的变体，CRLF 文件也能命中 LF 片段
    const candidates = [...new Set([oldRaw, stripped, adaptNewline(text, oldRaw), adaptNewline(text, stripped)])];
    let hit = null;
    for (const cand of candidates) {
      hit = locateUnique(text, cand);
      if (hit) break;
    }
    if (hit?.count) {
      rejected.push({ edit: e, reason: `原文命中 ${hit.count} 处，无法唯一定位` });
      continue;
    }

    if (hit?.start !== undefined) {
      const range = resolveRange(text, hit, deleting);
      const replacement = deleting ? '' : adaptNewline(text, newRaw);
      text = text.slice(0, range.start) + replacement + text.slice(range.end);
      applied.push(e);
      continue;
    }

    const loose = locateLooseLine(text, stripped);
    if (loose?.count) {
      rejected.push({ edit: e, reason: `原文命中 ${loose.count} 处，无法唯一定位` });
      continue;
    }
    if (loose?.start !== undefined) {
      const range = resolveRange(text, loose, deleting);
      const body = deleting ? '' : `${loose.indent}${newRaw.trim()}`;
      text = text.slice(0, range.start) + (deleting ? '' : adaptNewline(text, body)) + text.slice(range.end);
      applied.push(e);
      continue;
    }

    rejected.push({ edit: e, reason: `原文不存在：${oldRaw.slice(0, 80)}` });
  }

  if (rejected.length) return { text: null, applied, rejected };
  if (text === source) return { text: null, applied, rejected: [{ reason: '未产生任何改动' }] };
  // 安全阀：补丁不允许把文件改空
  if (!text.trim()) return { text: null, applied, rejected: [{ reason: '补丁会清空整个文件，已拒绝' }] };
  return { text, applied, rejected: [] };
}

/** 生成替换预览：只保留前若干行差异，供 CLI/面板展示 */
export function describeEdits(edits) {
  return (Array.isArray(edits) ? edits : []).map((e) => ({
    line: e.line,
    from: String(e.oldText || '').slice(0, 400),
    to: String(e.newText || '').slice(0, 400),
  }));
}

/** 调 LLM 生成修复编辑；未配置 LLM 时抛错，由上层降级为提示 */
export async function requestFix(config, finding, fileContent) {
  const llm = config?.llm || {};
  if (!llm.enabled || !llm.apiKey || !llm.model) {
    throw new Error('未启用深度审查（缺少 llm apiKey/model），无法自动生成补丁');
  }
  const target = readTarget(fileContent, finding.line);
  const body = {
    model: llm.model,
    temperature: 0,
    messages: [
      { role: 'system', content: FIX_SYSTEM_PROMPT },
      { role: 'user', content: buildFixPrompt(finding, target) },
    ],
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), llm.timeoutMs || 60000);
  try {
    const res = await fetch(`${String(llm.baseUrl).replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${llm.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const json = await res.json();
    const raw = json?.choices?.[0]?.message?.content ?? '';
    const parsed = parseFixEdits(raw);
    if (!parsed) throw new Error('模型输出无法解析为编辑 JSON');
    return { ...parsed, target };
  } finally {
    clearTimeout(timer);
  }
}

/** 写盘前备份到 dataDir/backup，避免误改无法回退 */
export function backupFile(filePath, dataDir) {
  const dir = path.join(dataDir, 'backup');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const target = path.join(dir, `${path.basename(filePath)}.${stamp}.bak`);
  fs.copyFileSync(filePath, target);
  return target;
}
