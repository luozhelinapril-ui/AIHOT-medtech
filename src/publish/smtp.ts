// 最小的 SMTP 客户端（不加依赖）：465 端口直接 TLS，其他端口（587）先明文再 STARTTLS；AUTH PLAIN 登录。
// 只用于把日报发到 ZL 自己的邮箱。密钥只从 .env 读（SMTP_USER / SMTP_PASS），不写日志。
import { connect as tcpConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export interface MailEnvelope {
  from: string;
  to: string[];
  /** 完整的 MIME 报文（CRLF 换行）。 */
  data: string;
}

export type MailTransport = (cfg: SmtpConfig, mail: MailEnvelope) => Promise<void>;

const TIMEOUT_MS = 30_000;

class Conn {
  private buf = "";
  private waiters: ((line: string) => void)[] = [];
  private lines: string[] = [];
  private failure: Error | null = null;
  sock!: Socket | TLSSocket;
  constructor(sock: Socket | TLSSocket) { this.attach(sock); }

  attach(sock: Socket | TLSSocket) {
    this.sock = sock;
    sock.setTimeout(TIMEOUT_MS, () => sock.destroy(new Error(`SMTP 超时（${TIMEOUT_MS / 1000} 秒无响应）`)));
    sock.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let i: number;
      while ((i = this.buf.indexOf("\r\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        const w = this.waiters.shift();
        if (w) w(line); else this.lines.push(line);
      }
    });
    sock.on("error", (err) => this.fail(err));
    sock.on("close", () => this.fail(new Error("SMTP 连接被服务器关闭")));
  }

  private fail(err: Error) {
    if (!this.failure) this.failure = err;
    for (const w of this.waiters.splice(0)) w("");
  }

  /** 读一条完整的回复（多行回复以“250-”续行、“250 ”结束）。 */
  async reply(): Promise<{ code: number; text: string }> {
    const out: string[] = [];
    for (;;) {
      const line = this.lines.shift() ?? await new Promise<string>((r) => this.waiters.push(r));
      if (this.failure && line === "") throw this.failure;
      out.push(line);
      if (/^\d{3}(?: |$)/.test(line)) return { code: Number(line.slice(0, 3)), text: out.join("\n") };
    }
  }

  async cmd(line: string, expect: number[], shown = line): Promise<string> {
    this.sock.write(line + "\r\n");
    const r = await this.reply();
    if (!expect.includes(r.code)) throw new Error(`SMTP ${shown.split(" ")[0]} 被拒绝：${r.text}`);
    return r.text;
  }
}

function open(host: string, port: number, tls: boolean): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tls ? tlsConnect({ host, port, servername: host }) : tcpConnect({ host, port });
    s.once(tls ? "secureConnect" : "connect", () => resolve(s));
    s.once("error", reject);
    s.setTimeout(TIMEOUT_MS, () => s.destroy(new Error(`连不上 ${host}:${port}（${TIMEOUT_MS / 1000} 秒超时）`)));
  });
}

export const smtpSend: MailTransport = async (cfg, mail) => {
  const implicitTls = cfg.port === 465;
  const c = new Conn(await open(cfg.host, cfg.port, implicitTls));
  try {
    const hello = await c.reply();
    if (hello.code !== 220) throw new Error(`SMTP 服务器没有就绪：${hello.text}`);
    let caps = await c.cmd("EHLO aihot-medtech.local", [250]);
    if (!implicitTls) {
      if (!/STARTTLS/i.test(caps)) throw new Error("SMTP 服务器不支持 STARTTLS，拒绝明文发送密码");
      await c.cmd("STARTTLS", [220]);
      const plain = c.sock;
      plain.removeAllListeners("data");
      plain.setTimeout(0);
      const secure = await new Promise<TLSSocket>((resolve, reject) => {
        const t = tlsConnect({ socket: plain, servername: cfg.host });
        t.once("secureConnect", () => resolve(t));
        t.once("error", reject);
      });
      c.attach(secure);
      caps = await c.cmd("EHLO aihot-medtech.local", [250]);
    }
    const token = Buffer.from(`\0${cfg.user}\0${cfg.pass}`).toString("base64");
    await c.cmd(`AUTH PLAIN ${token}`, [235], "AUTH");
    await c.cmd(`MAIL FROM:<${mail.from}>`, [250]);
    for (const to of mail.to) await c.cmd(`RCPT TO:<${to}>`, [250, 251]);
    await c.cmd("DATA", [354]);
    // 点填充：以“.”开头的行前面再加一个“.”
    const body = mail.data.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    await c.cmd(`${body}\r\n.`, [250], "DATA");
    await c.cmd("QUIT", [221]).catch(() => undefined);
  } finally {
    c.sock.destroy();
  }
};
