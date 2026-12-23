// 敏感凭据检测与脱敏（吸收灵枢两宽字符类与读侧兜底脱敏设计）：
//   1. 写侧 fail-closed：memory_save / memory_index 遇到真实凭据直接拒绝入库；
//   2. 两宽等价字符类：半角 + 全角（U+FF01..U+FF5E）词字符与两宽 lookaround 替代仅认 ASCII 的 \b，
//      彻底堵住全角写法（如「ｓｋ－…」「密码：ｐａｓｓ１２３４５６」）及中英紧邻无空格时的词边界绕过；
//   3. 中文凭据标签、JWT 与带密码连接串覆盖：识别「密码/密碼/口令/密钥: …」、三段式 JWT、postgres/redis/mongodb 连接串；
//   4. 读侧兜底掩码 redactSensitive()：历史遗留或工作区分块导出到上下文/Markdown 时确保凭据原文被替换为 [已脱敏:类别]。

const FW_DIGITS = "０-９";
const FW_UPPER = "Ａ-Ｚ";
const FW_LOWER = "ａ-ｚ";

export const WORD_CHARS = `A-Za-z0-9_${FW_DIGITS}${FW_UPPER}${FW_LOWER}＿`;
export const TOKEN_VALUE_CHARS = `${WORD_CHARS}\\-－`;
export const CRED_VALUE_CHARS = `${WORD_CHARS}@＠#＃$＄%％^＾&＆*＊!+/_\\.\\-－．～＝`;
const BEARER_VALUE_CHARS = `A-Za-z0-9._~+/=\\-${FW_DIGITS}${FW_UPPER}${FW_LOWER}＿．～／＋＝－`;

function toFullwidth(ch) {
  const code = ch.charCodeAt(0);
  return code >= 0x21 && code <= 0x7e ? String.fromCharCode(code + 0xfee0) : ch;
}

function twoWidth(word) {
  let out = "";
  for (const ch of word) {
    if (!/[A-Za-z0-9_-]/.test(ch)) {
      throw new Error(`twoWidth only accepts ASCII word/hyphen chars, got: ${word}`);
    }
    out += `[${ch}${toFullwidth(ch)}]`;
  }
  return out;
}

function toHalfwidthAscii(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code >= 0xff01 && code <= 0xff5e ? String.fromCharCode(code - 0xfee0) : text.charAt(i);
  }
  return out;
}

// 常见占位符/变量引用白名单：防止把代码文档里的 `密码: <your-password>` 或 `password = null` 误判成真实密钥
const BENIGN_PLACEHOLDER_VALUE_RE = /^(?:null|none|nil|true|false|undefined|empty|redacted|masked|secret|password|passwd|token|changeme|example|placeholder|your[_-]?[a-z0-9_-]*|process\.env\.[a-z0-9_]+|env\.[a-z0-9_]+|\$\{[^}]+\}|<[^>]+>|\*{4,}|x{4,}|\.{3,})$/i;

function isBenignLabeledMatch(fullMatch) {
  const normalized = toHalfwidthAscii(fullMatch);
  const sepMatch = normalized.match(/[:=]\s*["']?([^\s"',;，。；]+)/);
  if (!sepMatch) return false;
  const val = sepMatch[1].replace(/["']+$/, "");
  return BENIGN_PLACEHOLDER_VALUE_RE.test(val);
}

export const PATTERNS = [
  {
    name: "github-token",
    re: new RegExp(
      `(?<![${WORD_CHARS}])(?:${twoWidth("ghp")}|${twoWidth("gho")}|${twoWidth("ghu")}|${twoWidth("ghs")}|${twoWidth("ghr")})[_＿][${WORD_CHARS}]{20,}(?![${WORD_CHARS}])`,
      "g",
    ),
  },
  {
    name: "github-fine-grained-pat",
    re: new RegExp(
      `(?<![${WORD_CHARS}])${twoWidth("github")}[_＿]${twoWidth("pat")}[_＿][${WORD_CHARS}]{20,}(?![${WORD_CHARS}])`,
      "g",
    ),
  },
  {
    name: "openai-style-key",
    re: new RegExp(
      `(?<![${WORD_CHARS}])${twoWidth("sk")}[\\-－][${TOKEN_VALUE_CHARS}]{16,}(?![${WORD_CHARS}])`,
      "g",
    ),
  },
  {
    name: "aws-access-key",
    re: new RegExp(
      `(?<![${WORD_CHARS}])(?:${twoWidth("AKIA")}|${twoWidth("ASIA")})[0-9A-Z${FW_DIGITS}${FW_UPPER}]{16}(?![${WORD_CHARS}])`,
      "g",
    ),
  },
  {
    name: "x-access-token",
    re: new RegExp(
      `(?<![${WORD_CHARS}])${twoWidth("x-access-token")}[:：][${TOKEN_VALUE_CHARS}]{8,}`,
      "gi",
    ),
  },
  {
    name: "bearer-token",
    re: new RegExp(
      `(?<![${WORD_CHARS}])${twoWidth("bearer")}\\s+[${BEARER_VALUE_CHARS}]{16,}`,
      "gi",
    ),
  },
  {
    name: "private-key-block",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    name: "jwt-token",
    re: new RegExp(
      `(?<![${WORD_CHARS}])${twoWidth("eyJ")}[${TOKEN_VALUE_CHARS}]{10,}[.．]${twoWidth("eyJ")}[${TOKEN_VALUE_CHARS}]{10,}[.．][${TOKEN_VALUE_CHARS}]{10,}`,
      "g",
    ),
  },
  {
    name: "uri-credentials",
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^/\s:@<${]*:[^/\s@<${]{4,}@[^/\s]+/gi,
  },
  {
    name: "labeled-secret",
    re: new RegExp(
      `(?<![${WORD_CHARS}])` +
      `(?:${twoWidth("api")}[_＿\\-－]?${twoWidth("key")}|${twoWidth("apikey")}` +
      `|${twoWidth("access")}[_＿\\-－]?(?:${twoWidth("key")}|${twoWidth("token")})` +
      `|${twoWidth("secret")}|${twoWidth("token")}|${twoWidth("password")}|${twoWidth("passwd")}|${twoWidth("pwd")})` +
      `(?![${WORD_CHARS}])[\\s"':=＝：]+["']?[${CRED_VALUE_CHARS}]{16,}`,
      "gi",
    ),
    filter: (m) => !isBenignLabeledMatch(m),
  },
  {
    name: "cjk-labeled-secret",
    re: new RegExp(
      `(?:密码|密碼|口令|密钥|密鑰|パスワード)\\s*[:：=＝]\\s*["']?[${CRED_VALUE_CHARS}]{6,}`,
      "gi",
    ),
    filter: (m) => !isBenignLabeledMatch(m),
  },
];

export function findSensitive(text) {
  const s = String(text ?? "");
  if (!s) return [];
  const hasUnderscore = s.includes("_") || s.includes("＿");
  const hasHyphen = s.includes("-") || s.includes("－");
  const hasColon = s.includes(":") || s.includes("：");
  const hasColonOrEq = hasColon || s.includes("=") || s.includes("＝");
  const hasDot = s.includes(".") || s.includes("．");
  const hits = [];
  for (const p of PATTERNS) {
    if ((p.name === "github-token" || p.name === "github-fine-grained-pat") && !hasUnderscore) continue;
    if (p.name === "openai-style-key" && !hasHyphen) continue;
    if (p.name === "x-access-token" && !hasColon) continue;
    if (p.name === "private-key-block" && !s.includes("-----BEGIN ")) continue;
    if (p.name === "jwt-token" && !hasDot) continue;
    if (p.name === "uri-credentials" && !s.includes("://")) continue;
    if (p.name === "cjk-labeled-secret" && (!hasColonOrEq || !/[密口パ]/.test(s))) continue;
    p.re.lastIndex = 0;
    let match;
    while ((match = p.re.exec(s)) !== null) {
      const val = match[0];
      if (typeof p.filter !== "function" || p.filter(val)) {
        hits.push({ name: p.name, sample: val.slice(0, 40) });
        break;
      }
      if (val.length === 0) p.re.lastIndex++;
    }
  }
  return hits;
}

export function isSensitive(text) {
  return findSensitive(text).length > 0;
}

/**
 * 读侧/导出侧兜底脱敏：将文本中命中的敏感片段替换为 `[已脱敏:<name>]`，其余正文逐字节保留。
 */
export function redactSensitive(text) {
  const s = String(text ?? "");
  if (!s) return s;
  let out = s;
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    out = out.replace(p.re, (match) => {
      if (typeof p.filter === "function" && !p.filter(match)) return match;
      return `[已脱敏:${p.name}]`;
    });
  }
  return out;
}
