// 地区按事件归属。来源、公司总部、论文作者单位和参会地都不能单独证明事件发生地。
export interface MarketInput {
  title: string;
  summary?: string;
  body?: string;
  sourceId: string;
  /** 仅接收注册记录的实施地点。期刊、作者和机构的国家字段不属于这里。 */
  countries?: string[];
  eventType: string;
  extra?: Record<string, unknown>;
}

type Basis = "登记地点" | "研究地点" | "调查对象" | "监管市场" | "商业化市场" | "交易标的" | "未知";
export interface Market {
  region: string;
  basis: Basis;
  evidence?: string;
  countries?: string[];
}

type Place = { region: string; country?: string };
const names = new Map<string, Place>();
function label(region: string, country: string | undefined, ...aliases: string[]) {
  const place = { region, country };
  for (const alias of [country, ...aliases]) if (alias) names.set(alias.toLowerCase(), place);
}

// 只归一原文有地理指向的称谓。EU、欧洲等只给地区，不把整个辖区展开成成员国。
label("美国", "United States", "US", "U.S.", "USA", "U.S.A.", "United States of America", "美国",
  "California", "North Carolina", "Texas", "Massachusetts", "Pennsylvania");
label("欧洲", undefined, "Europe", "European", "EU", "欧洲", "欧盟");
label("欧洲", "United Kingdom", "United Kingdom of Great Britain and Northern Ireland", "UK", "U.K.", "英国");
label("欧洲", "Germany", "German", "德国", "Saarland", "Bavaria");
label("欧洲", "France", "French", "法国");
label("欧洲", "Spain", "Spanish", "西班牙");
label("欧洲", "Switzerland", "Swiss", "瑞士");
label("欧洲", "Italy", "Italian", "意大利");
for (const name of ["Austria", "Belgium", "Bulgaria", "Croatia", "Cyprus", "Czechia", "Czech Republic", "Denmark", "Estonia",
  "Finland", "Greece", "Hungary", "Iceland", "Ireland", "Latvia", "Lithuania", "Luxembourg", "Malta", "Netherlands",
  "Norway", "Poland", "Portugal", "Romania", "Slovakia", "Slovenia", "Sweden"]) label("欧洲", name);
label("中国", "China", "Chinese", "中国");
label("日本", "Japan", "Japanese", "日本");
label("韩国", "South Korea", "Korea, Republic of", "Republic of Korea", "Korean", "韩国");
label("加拿大", "Canada", "Canadian", "加拿大");
label("澳大利亚", "Australia", "Australian", "澳大利亚");
label("以色列", "Israel", "Israeli", "以色列");
label("其他", "Saudi Arabia", "沙特阿拉伯", "沙特");
label("其他", "Singapore", "新加坡");
label("其他", "India", "印度", "Western Maharashtra", "Maharashtra");
label("其他", undefined, "EMEA", "Middle East", "Africa", "APAC", "Asia Pacific", "North America", "Latin America");
for (const name of ["Brazil", "Mexico", "New Zealand", "Hong Kong", "Thailand", "Turkey", "Türkiye", "United Arab Emirates"]) label("其他", name);

const jurisdictions = new Map<string, Place>([
  ["FDA", { region: "美国", country: "United States" }], ["510(k)", { region: "美国", country: "United States" }],
  ["MHRA", { region: "欧洲", country: "United Kingdom" }], ["UKCA", { region: "欧洲", country: "United Kingdom" }],
  ["CE", { region: "欧洲" }], ["NMPA", { region: "中国", country: "China" }], ["国家药监局", { region: "中国", country: "China" }],
  ["PMDA", { region: "日本", country: "Japan" }], ["MFDS", { region: "韩国", country: "South Korea" }],
  ["TGA", { region: "澳大利亚", country: "Australia" }], ["Health Canada", { region: "加拿大", country: "Canada" }]
]);

function result(basis: Basis, places: Place[], evidence: string): Market {
  const regions = new Set(places.map(place => place.region));
  const countries = [...new Set(places.flatMap(place => place.country ? [place.country] : []))];
  return {
    region: regions.size === 1 ? places[0].region : "其他", basis, evidence,
    ...(countries.length ? { countries } : {})
  };
}

const location = "(?<![a-z])(?:" + [...names.keys()].sort((a, b) => b.length - a.length)
  .map(name => name.replaceAll(".", "\\.")).join("|") + ")(?![a-z])";
const places = location + "(?:(?:, (?:and )?| and | & |、|和|及)(?:the )?" + location + ")*";
const rule = (prefix: string, suffix = "") => new RegExp(prefix + "(?<places>" + places + ")" + suffix, "gi");
const token = new RegExp(location, "gi");

function find(text: string, basis: Basis, pattern: RegExp): Market | undefined {
  const found: Place[] = [];
  const evidence = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const area = match.groups!.places;
    if (/\bus\b/.test(area)) continue; // “contact us” 中的代词
    const before = text.slice(0, match.index);
    if (/\b(?:not|no|never|without|no plans to|outside|other than|except)\s+$/i.test(before)) continue;
    for (const name of area.matchAll(token)) {
      const place = names.get(name[0].toLowerCase())!;
      if (!found.includes(place)) {
        found.push(place);
        evidence.add(match[0].trim().replace(/^\. /, ""));
      }
    }
  }
  if (found.length) return result(basis, found, [...evidence].join(" / "));
}

const rx = String.raw;
// 先绑定研究动作，再读院名后面的地点。不能把作者、会议、申办方或量表名称当作实施地点。
const site = rule(rx`\b(?:recruited|enrolled|conducted|performed|randomi[sz]ed|treated|(?:study|trial|\d+) (?:sites?|cent(?:er|re)s?|hospitals?)) (?:in|at|across|from) (?:the )?`
  + rx`(?:(?:[\w-]+ ){0,5}(?:clinics?|hospitals?|sites?|cent(?:er|re)s?|facilities)(?: of (?:[\w-]+ ){1,5}in | in |, )(?:the )?(?:[\w-]+(?:, | \())?)?`, rx`\)?`);
const sample = rule(rx`\(`, rx`[;,] n\s*=\s*\d+\)`);
const studyTitle = rule(rx`\b(?:surgery|trial|study|survey|cohort|registry) (?:in|across) (?:the )?`);
const hospital = rule(rx`\b(?:surgery|implantation|undergoing (?:[\w-]+ ){0,3}[\w-]+) at (?:the )?(?:Department of [\w ]+, )?`, rx`,? (?:University )?(?:Medical Cent(?:er|re)|Hospital)\b`);
const setting = rule(rx`(?:^|\. )(?:(?:[\w-]+ ){0,3}Clinic, )?(?:[\w-]+ ){0,3}Hospital (?:of [\w-]+, |in )`, rx`\.(?= (?:This was a|A (?:prospective|retrospective)) )`);
const respondents = rule(rx`\b(?:Most |All )?(?:respondents|participants|surgeons|physicians) practi[cs]ed in (?:the )?`);
const inChinese = rule("在", "(?:开展|入组|招募|实施|进行)");
function study(title: string, text: string): Market | undefined {
  return find(text, "研究地点", site) ?? find(text, "研究地点", sample)
    ?? find(text, "研究地点", hospital) ?? find(text, "研究地点", setting)
    ?? find(text, "研究地点", inChinese) ?? find(title, "研究地点", studyTitle)
    ?? find(text, "调查对象", respondents);
}

const destination = rule(rx`\b(?:launch(?:es|ed|ing)?|commerciali[sz](?:e[sd]?|ation)|commercial use|distribut(?:es?|ion|ed)|availability|available|rollout|market)(?: [\w’-]+){0,5}? (?:in|into|across|throughout|to) (?:the )?`);
const market = rule("", rx` (?:market|launch|clearance|approval|commerciali[sz]ation|distribution rights)\b`);
const deployment = rule(rx`\b(?:deploy(?:s|ed|ing)?|install(?:s|ed|ing)?|supply|deliver(?:s|ed|ing)?)(?: [\w’-]+){0,9} (?:across|in|at|to) (?:its |the )?(?:\w+ )?hospitals? in (?:the state of )?`);
const hospitalMarket = rule(rx`\b(?:across|to) (?:its |the )?`, rx`-based hospitals?\b`);
const chineseLaunch = rule("", "(?:上市|市场|获批|商业化|首例|推出)");
const target = rule(rx`(?:投资|收购|并购|\b(?:invest(?:s|ed)? in|acquires?|buys?|acquisition of) (?:the )?)`, rx`(?:-based\b|(?=[\u4e00-\u9fff]))`);
const titleTarget = /\b(?:invest(?:s|ed)? in|acquires?|buys?|acquisition of) (?:the )?(?:\w+ (?:firm|startup|company|maker) )?([A-Z][\w-]*(?: [A-Z][\w-]*){0,2})/;
const joinedGroup = /\bwelcomes? ([A-Z][\w-]*(?: [A-Z][\w-]*){0,3}) to (?:the|its) group (?:following|after) (?:its )?acquisition by\b/;
function deal(title: string, text: string): Market | undefined {
  const direct = find(title, "交易标的", target);
  if (direct) return direct;
  // 标题中明确承接投资/收购的名称，才可和正文的所在地相连。不能拿出资方或分销区域代填。
  const entity = joinedGroup.exec(title)?.[1] ?? titleTarget.exec(title)?.[1] ?? titleTarget.exec(text)?.[1];
  if (!entity || !title.includes(entity)) return;
  return find(text, "交易标的", rule("", "-based " + entity + "\\b"))
    ?? find(text, "交易标的", rule("\\b" + entity + ", (?:a|an|the) ", "-based\\b"))
    ?? find(text, "交易标的", rule("\\b" + entity + rx`,? (?:is )?(?:headquartered|based) in (?:the )?`))
    ?? find(text, "交易标的", rule("\\b" + entity.split(" ")[0] + rx` (?:buy|deal|acquisition) [^.!?]{0,60}(?:investor in|shareholder of|stake in) the (?:[\w-]+, )?`, "-based (?:company|firm|startup)"));
}

const approvalIn = rule(rx`\b(?:clearance|approval|authori[sz]ation|approved|cleared|recalled) in (?:the )?`);
const approvalBy = rule("", rx`(?: (?:approval|clearance)|获批|获准上市)`);
function regulation(title: string): Market | undefined {
  const current = title.split(/\b(?:after|following|previously)\b/i)[0].trim();
  const matches = [...current.matchAll(/\b(?:FDA|510\(k\)|NMPA|MHRA|UKCA|PMDA|MFDS|TGA|Health Canada)(?![A-Za-z])|国家药监局|CE(?:[- ]mark(?:ing)?\b|认证)/g)];
  if (matches.length) return result("监管市场", matches.map(([m]) => jurisdictions.get(m.startsWith("CE") ? "CE" : m)!), current);
  return find(current, "监管市场", approvalIn) ?? find(current, "监管市场", approvalBy);
}

export function inferMarket(input: MarketInput): Market {
  const { title, sourceId, eventType, extra } = input;
  const unknown: Market = { region: "未知", basis: "未知" };
  const clinical = /^(?:trial_\w+|research|review_or_guideline|first_in_human)$/.test(eventType) || sourceId === "ctgov";
  const entries = input.countries?.length ? input.countries : sourceId === "ctgov" ? extra?.countries : undefined;
  if ((clinical || !eventType) && sourceId !== "pubmed" && Array.isArray(entries)) {
    const sites = entries.filter((s): s is string => typeof s === "string" && !!s.trim() && !/^(?:unknown|n\/a|未知)$/i.test(s.trim())).map(s => s.trim());
    if (sites.length) return result("登记地点", sites.map(s => names.get(s.toLowerCase()) ?? { region: "其他", country: s }), sites.join(" / "));
  }
  const article = (s?: string) => (s ?? "").split(/\b(?:lead sponsor:|related articles|recommended reading|(?:author )?affiliations?:)/i)[0];
  const summary = article(input.summary);
  const body = article(input.body);
  const text = [title, summary, body].map(line => line.replace(/\s+/g, " ")).join("\n");
  if (clinical) {
    // 监管路径评论有辖区，不以文章中顺带提及的器械审批推断试验实施地。
    if (eventType === "research" && /\b510\(k\) pathway\b/i.test(title)) return regulation(title) ?? unknown;
    return study(title, text) ?? unknown;
  }
  if (eventType === "regulatory_approval" || eventType === "recall_safety" || eventType === "regulatory_policy" || !eventType) {
    if (["fda-510k", "fda-recall"].includes(sourceId) && extra?.market === "US") {
      return result("监管市场", [jurisdictions.get("FDA")!], "FDA · market=US");
    }
    const decision = regulation(title);
    if (decision) return decision;
  }
  if (eventType === "m_and_a") return deal(title, text) ?? unknown;
  const commercial = find(title, "商业化市场", destination) ?? find(title, "商业化市场", market) ?? find(title, "商业化市场", chineseLaunch);
  if (commercial) return commercial;
  if (eventType === "commercial_milestone") {
    const installed = find(text, "商业化市场", deployment) ?? find(text, "商业化市场", hospitalMarket);
    if (installed) return installed;
  }
  if (eventType === "financing" || !eventType) {
    const acquired = deal(title, text);
    if (acquired) return acquired;
  }
  if (!eventType) {
    const location = study(title, text);
    if (location) return location;
  }
  const explicit = find(summary, "商业化市场", destination) ?? find(summary, "商业化市场", chineseLaunch);
  if (explicit) return explicit;
  if (eventType === "product_launch" || eventType === "regulatory_approval") {
    // 上市稿借正文补监管地时，要求获准产品和标题同名，排除背景中其它产品的审批。
    const approval = /\b(?:received|secured|obtained|obtains|wins) (?:an? )?FDA (?:510\(k\) )?(?:clearance|approval) to market (?:the )?([^,.;\n]{1,60})/i.exec(text);
    if (approval && !/\b(?:previously|earlier|already|never|not) $/i.test(text.slice(0, approval.index))) {
      const words = new Set(title.toLowerCase().match(/[\w-]+/g));
      const sameProduct = approval[1].split(/\s+/).some(word => /^[A-Z][\w-]+$/.test(word)
        && !/^(?:Medical|Surgical|System|Device|Implant|Platform|Technology)$/.test(word) && words.has(word.toLowerCase()));
      if (sameProduct) return result("监管市场", [jurisdictions.get("FDA")!], approval[0]);
    }
  }
  const global = /\b(?:global launch|launch(?:es|ed)? worldwide|available globally)\b|全球上市|全球首发/i.exec(title);
  return global ? result("商业化市场", [{ region: "全球" }], global[0]) : unknown;
}
