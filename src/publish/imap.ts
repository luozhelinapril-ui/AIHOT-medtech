// 最小的 IMAP 客户端（不加依赖，W6）：993 端口 TLS，LOGIN → SELECT INBOX → UID SEARCH → UID FETCH BODY.PEEK[] → LOGOUT。
// 只读：用 BODY.PEEK 取信，不标已读、不删、不移动。账号密码与 SMTP 相同（iCloud 的 App 专用密码），只从 .env 读，不写日志。
import { connect as tlsConnect, type TLSSocket } from "node:tls";

export interface ImapConfig { host: string; port: number; user: string; pass: string }
export interface FetchedMessage { uid: number; raw: Buffer }
export interface FetchQuery { sinceDate: Date; from: string[]; minUid: number; limit: number }
export type ImapFetcher = (cfg: ImapConfig, q: FetchQuery) => Promise<{ uidValidity: number; messages: FetchedMessage[] }>;

const TIMEOUT_MS = 30_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const imapDate = (d: Date) => `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** 一条逻辑响应行：文字部分（字面量位置留 {n}）+ 其中的字面量。 */
interface RespLine { text: string; literals: Buffer[] }

class Conn {
  private buf = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private seq = 0;
  sock: TLSSocket;
  constructor(sock: TLSSocket) {
    this.sock = sock;
    sock.setTimeout(TIMEOUT_MS, () => sock.destroy(new Error(`IMAP 超时（${TIMEOUT_MS / 1000} 秒无响应）`)));
    sock.on("data", (chunk: Buffer) => { this.buf = Buffer.concat([this.buf, chunk]); this.wake?.(); });
    sock.on("error", (err) => { this.failure ??= err; this.wake?.(); });
    sock.on("close", () => { this.failure ??= new Error("IMAP 连接被服务器关闭"); this.wake?.(); });
  }

  private async need(test: () => number): Promise<number> {
    for (;;) {
      const n = test();
      if (n >= 0) return n;
      if (this.failure) throw this.failure;
      await new Promise<void>((r) => { this.wake = r; });
      this.wake = null;
    }
  }

  async line(): Promise<RespLine> {
    const out: RespLine = { text: "", literals: [] };
    for (;;) {
      const i = await this.need(() => this.buf.indexOf("\r\n"));
      const part = this.buf.subarray(0, i).toString("utf8");
      this.buf = this.buf.subarray(i + 2);
      out.text += part;
      const m = /\{(\d+)\}$/.exec(part);
      if (!m) return out;
      const n = Number(m[1]);
      await this.need(() => (this.buf.length >= n ? n : -1));
      out.literals.push(Buffer.from(this.buf.subarray(0, n)));
      this.buf = this.buf.subarray(n);
    }
  }

  /** 发命令，读到带标签的结束行；返回之前的未标记行。NO / BAD 抛错。 */
  async cmd(command: string, shown = command): Promise<RespLine[]> {
    const tag = `a${++this.seq}`;
    this.sock.write(`${tag} ${command}\r\n`);
    const lines: RespLine[] = [];
    for (;;) {
      const l = await this.line();
      if (l.text.startsWith(`${tag} `)) {
        if (!/^\S+ OK/i.test(l.text)) throw new Error(`IMAP ${shown.split(" ")[0]} 失败：${l.text.slice(tag.length + 1, 200)}`);
        return lines;
      }
      lines.push(l);
    }
  }
}

export const imapFetch: ImapFetcher = async (cfg, q) => {
  const sock = await new Promise<TLSSocket>((resolve, reject) => {
    const s = tlsConnect({ host: cfg.host, port: cfg.port, servername: cfg.host });
    s.once("secureConnect", () => resolve(s));
    s.once("error", reject);
    s.setTimeout(TIMEOUT_MS, () => s.destroy(new Error(`连不上 ${cfg.host}:${cfg.port}（${TIMEOUT_MS / 1000} 秒超时）`)));
  });
  const c = new Conn(sock);
  try {
    const hello = await c.line();
    if (!/^\* (OK|PREAUTH)/i.test(hello.text)) throw new Error(`IMAP 服务器没有就绪：${hello.text.slice(0, 120)}`);
    await c.cmd(`LOGIN ${quote(cfg.user)} ${quote(cfg.pass)}`, "LOGIN");
    const sel = await c.cmd("SELECT INBOX");
    const uidValidity = Number(sel.map((l) => /\[UIDVALIDITY (\d+)\]/i.exec(l.text)?.[1]).find(Boolean) ?? 0);
    const uids = new Set<number>();
    for (const from of q.from) {
      const res = await c.cmd(`UID SEARCH SINCE ${imapDate(q.sinceDate)} FROM ${quote(from)}`);
      for (const l of res) {
        const m = /^\* SEARCH ?(.*)$/i.exec(l.text);
        if (m) for (const u of m[1]!.trim().split(/\s+/).filter(Boolean)) uids.add(Number(u));
      }
    }
    const want = [...uids].filter((u) => u >= q.minUid).sort((a, b) => a - b).slice(-q.limit);
    const messages: FetchedMessage[] = [];
    if (want.length) {
      const res = await c.cmd(`UID FETCH ${want.join(",")} (UID BODY.PEEK[])`);
      for (const l of res) {
        const uid = Number(/UID (\d+)/i.exec(l.text)?.[1] ?? 0);
        if (uid && l.literals[0]) messages.push({ uid, raw: l.literals[0] });
      }
    }
    await c.cmd("LOGOUT").catch(() => undefined);
    return { uidValidity, messages };
  } catch (err) {
    throw new Error((err as Error).message.replaceAll(cfg.pass, "***"));
  } finally {
    sock.destroy();
  }
};
