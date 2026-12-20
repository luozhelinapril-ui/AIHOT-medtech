// 一个小而宽容的 XML 解析器，够读 RSS 2.0、RSS 1.0（RDF）、Atom 和 PubMed efetch XML。
// 不校验、不报错：标签不配对时尽量按嵌套关系恢复。为了零依赖而自写，只覆盖本项目用到的情况。
import { decodeEntities } from "./text.ts";

export interface XmlNode {
  name: string;                       // 原始标签名，含命名空间前缀，如 "dc:date"
  attrs: Record<string, string>;
  children: Array<XmlNode | string>;  // 字符串是已解码的文本（CDATA 原样保留）
}

const ATTR = /([^\s=/>]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: "#root", attrs: {}, children: [] };
  const stack: XmlNode[] = [root];
  const top = () => stack[stack.length - 1]!;
  const src = xml.replace(/^﻿/, "");
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) { pushText(top(), src.slice(i)); break; }
    if (lt > i) pushText(top(), src.slice(i, lt));
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      const stop = end === -1 ? src.length : end;
      top().children.push(src.slice(lt + 9, stop));
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) {
      const end = src.indexOf(">", lt);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    const gt = findTagEnd(src, lt);
    if (gt === -1) { pushText(top(), src.slice(lt)); break; }
    const raw = src.slice(lt + 1, gt);
    i = gt + 1;
    if (raw.startsWith("/")) {
      const name = raw.slice(1).trim().toLowerCase();
      const idx = stack.map((n) => n.name.toLowerCase()).lastIndexOf(name);
      if (idx > 0) stack.length = idx;      // 关闭到匹配的那一层；找不到匹配就忽略这个结束标签
      continue;
    }
    const selfClosing = raw.endsWith("/");
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const nameMatch = /^([^\s/>]+)/.exec(body);
    if (!nameMatch) continue;
    const node: XmlNode = { name: nameMatch[1]!, attrs: {}, children: [] };
    ATTR.lastIndex = nameMatch[1]!.length;
    for (let m = ATTR.exec(body); m; m = ATTR.exec(body)) {
      node.attrs[m[1]!] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
    }
    top().children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function findTagEnd(src: string, from: number): number {
  let quote: string | null = null;
  for (let j = from + 1; j < src.length; j++) {
    const c = src[j];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === ">") return j;
    else if (c === "<") return -1;
  }
  return -1;
}

function pushText(node: XmlNode, text: string) {
  if (text) node.children.push(decodeEntities(text));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 直接子元素。name 可写成 "a|b" 表示任一。 */
export function kids(node: XmlNode | undefined, name?: string): XmlNode[] {
  if (!node) return [];
  const names = name?.split("|");
  return node.children.filter((c): c is XmlNode => typeof c !== "string" && (!names || names.some((n) => same(c.name, n))));
}

export function kid(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return kids(node, name)[0];
}

/** 所有后代元素（深度优先）。 */
export function descendants(node: XmlNode | undefined, name: string): XmlNode[] {
  const out: XmlNode[] = [];
  const names = name.split("|");
  const walk = (n: XmlNode) => {
    for (const c of n.children) {
      if (typeof c === "string") continue;
      if (names.some((x) => same(c.name, x))) out.push(c);
      walk(c);
    }
  };
  if (node) walk(node);
  return out;
}

/** 元素内全部文本（含后代），不去空白。 */
export function textOf(node: XmlNode | undefined): string {
  if (!node) return "";
  return node.children.map((c) => (typeof c === "string" ? c : textOf(c))).join("");
}

/** 直接子元素的文本，去首尾空白。 */
export function kidText(node: XmlNode | undefined, name: string): string {
  return textOf(kid(node, name)).trim();
}
