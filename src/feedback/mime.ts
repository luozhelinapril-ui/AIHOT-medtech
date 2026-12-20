// 解析收到的邮件（W6）：头部（含 RFC 2047 编码的主题与发件人）、多段正文、base64 / quoted-printable、字符集。
// 只为读 ZL 的回复：取第一段 text/plain，没有就把 text/html 去掉标签。纯函数，不访问网络。

export interface ParsedMail {
  messageId: string;
  inReplyTo: string;
  references: string;
  from: string;          // 发件地址（小写）
  subject: string;
  date: string;
  text: string;
}

const decodeBytes = (bytes: Buffer, charset = "utf-8"): string => {
  try {
    return new TextDecoder(charset.toLowerCase().replace(/^gb2312$/, "gb18030"), { fatal: false }).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
};

function qpBytes(s: string, header = false): Buffer {
  const src = header ? s.replace(/_/g, " ") : s.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "=" && /^[0-9A-F]{2}$/i.test(src.slice(i + 1, i + 3))) { out.push(parseInt(src.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(src.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

/** RFC 2047：=?UTF-8?B?...?= / =?gb2312?Q?...?=；相邻的编码词之间的空白去掉。 */
export function decodeWords(s: string): string {
  return s.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_m, cs: string, enc: string, data: string) =>
    decodeBytes(enc.toUpperCase() === "B" ? Buffer.from(data, "base64") : qpBytes(data, true), cs));
}

/** 头部：键小写；续行合并。raw 是 latin1 字符串（一个字符一个字节）。 */
function parseHeaders(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of raw.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!map.has(k)) map.set(k, line.slice(i + 1).trim());
  }
  return map;
}

const param = (h: string, name: string) => new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(h)?.slice(1).find((x) => x !== undefined);

interface Part { type: string; charset: string; body: string }

/** 拆成叶子段（latin1 字符串形式的原始字节）。 */
function leaves(raw: string, depth = 0): Array<{ headers: Map<string, string>; body: string }> {
  const sep = /\r?\n\r?\n/.exec(raw);
  const head = sep ? raw.slice(0, sep.index) : raw;
  const body = sep ? raw.slice(sep.index + sep[0].length) : "";
  const headers = parseHeaders(head);
  const ct = headers.get("content-type") ?? "text/plain";
  const boundary = param(ct, "boundary");
  if (/^multipart\//i.test(ct) && boundary && depth < 5) {
    const chunks = body.split(`--${boundary}`).slice(1);
    return chunks.filter((c) => !c.startsWith("--")).flatMap((c) => leaves(c.replace(/^\r?\n/, ""), depth + 1));
  }
  return [{ headers, body }];
}

function decodePart(p: { headers: Map<string, string>; body: string }): Part {
  const ct = p.headers.get("content-type") ?? "text/plain";
  const enc = (p.headers.get("content-transfer-encoding") ?? "7bit").toLowerCase();
  const bytes = enc === "base64" ? Buffer.from(p.body.replace(/\s+/g, ""), "base64") : enc === "quoted-printable" ? qpBytes(p.body) : Buffer.from(p.body, "latin1");
  const charset = param(ct, "charset") ?? "utf-8";
  return { type: ct.split(";")[0]!.trim().toLowerCase(), charset, body: decodeBytes(bytes, charset) };
}

export const htmlToText = (html: string) => html
  .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
  .replace(/<blockquote[\s\S]*$/i, "\n>")          // 引用的原信从这里开始
  .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, "\n")
  .replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

export function parseMail(raw: Buffer): ParsedMail {
  const s = raw.toString("latin1");
  const sep = /\r?\n\r?\n/.exec(s);
  const headers = parseHeaders(sep ? s.slice(0, sep.index) : s);
  const hdr = (k: string) => decodeWords(decodeBytes(Buffer.from(headers.get(k) ?? "", "latin1")));
  const fromRaw = hdr("from");
  const from = (/<([^>]+)>/.exec(fromRaw)?.[1] ?? fromRaw).trim().toLowerCase();
  const parts = leaves(s).map(decodePart);
  const plain = parts.find((p) => p.type === "text/plain");
  const html = parts.find((p) => p.type === "text/html");
  const text = plain ? plain.body : html ? htmlToText(html.body) : "";
  return { messageId: hdr("message-id"), inReplyTo: hdr("in-reply-to"), references: hdr("references"), from, subject: hdr("subject"), date: hdr("date"), text: text.replace(/\r\n/g, "\n") };
}
