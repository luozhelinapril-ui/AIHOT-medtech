import { inferMarket } from "./markets.ts";

// 一个事件只有一个主要术式。采集标签只作兜底，避免把综合媒体或某家公司的所有消息归为同一专科。
const SURGERY: ReadonlyArray<[topic: string, specialty: string, pattern: RegExp]> = [
  ["general_uro_gyn", "耳鼻喉", /\b(?:otolaryng\w*|cochlear|sinus surgery|tympanoplasty)\b|耳鼻喉|耳蜗|鼻窦手术|鼻内镜手术/i],
  ["neurosurgery", "神经外科", /\b(?:brain[- ](?:computer|machine) interface\w*|BCIs?|stentrode|deep brain stimulation|DBS|intracortical|neuroprosthe\w*)\b|脑机接口|脑深部刺激|皮层神经假体/i],
  ["ophthalmology", "眼科", /\b(?:ophthalm\w*|cataracts?|glaucoma|retin(?:a|al|opathy)|macular degeneration|cornea\w*|refractive surgery|intraocular|ocular|vitrectomy|phacoemulsification|IOLs?|MIGS|eye surgery)\b|眼科|眼内|白内障|青光眼|眼底|眼压|视网膜|人工晶状体|角膜|玻璃体切除/i],
  ["ophthalmology", "口腔", /\b(?:dental|implant dentistry|oral surgery|maxillofacial surgery|periodontal|orthognathic|sinus lift|alveolar ridge|edentul\w*|intraoral scan\w*|guided implant surgery|tooth (?:loss|extraction))\b|种植牙|牙种植|口腔(?:种植|外科|手术|扫描)|牙科(?:植入|种植|手术|机器人|导航)|牙槽骨|牙周|拔牙|正颌手术|颌面外科/i],
  ["ophthalmology", "整形", /\b(?:plastic surgery|aesthetic (?:device\w*|surgery|medicine)|cosmetic surgery|breast (?:reconstruction|implants?|augmentation)|implant[- ](?:based )?reconstruction|liposuction|(?:body|face) contouring|rhinoplasty|microneedling|laser resurfacing|skin resurfacing|facial rejuvenation|skin laxity|acne scars?|facelift)\b|整形(?:外科|重建|手术)|乳房(?:重建|假体|整形)|隆胸|射频微针|美容激光|医美器械|吸脂|隆鼻/i],
  ["general_uro_gyn", "妇科", /\b(?:gyn(?:ae|e)col\w*|uterine|hyster(?:o\w*|ectom\w*)|endometriosis|myomectomy|ovarian|vaginal|pelvic organ prolapse)\b|妇科|子宫|卵巢|阴道|盆腔脏器脱垂/i],
  ["cardio_interventional", "介入与血管", /\b(?:neurovascular|thrombectomy|endovascular|carotid|aneurysm|intravascular|arterial|arteries|artery|vascular surgery|embolic protection|embolization|angioplasty|IVL|PCI)\b|神经介入|血管内|颈动脉|动脉瘤|血栓抽吸|机械取栓|血管外科|血管介入|冠脉介入/i],
  ["cardio_interventional", "心血管与结构性心脏病", /\b(?:cardiac|cardio\w*|heart|coronary|atrial|aortic|mitral|tricuspid|ventricular|electrophysiol\w*|AFib|pacemakers?|TAVI|TAVR|LAAC|LVAD)\b|心脏|心血管|冠脉|瓣膜|心律|房颤|起搏器|主动脉/i],
  ["cardio_interventional", "胸外", /\b(?:thoracic surgery|lobectomy|thoracoscopy|bronchoscop\w*|lung resection)\b|胸外|支气管镜|肺切除|肺叶切除/i],
  ["neurosurgery", "神经外科", /\b(?:neurosurg\w*|brain|neural interface\w*|neurostimulat\w*|neuromodulat\w*|intracranial|cranial|epilepsy|thalamic|hippocamp\w*|spinal cord stimulat\w*|transsphenoidal|stereotactic neurosurgery)\b|神经外科|神经调控|神经刺激|脑深部|颅内|立体定向|经鼻蝶|癫痫|海马|丘脑/i],
  ["ortho_spine", "骨科与脊柱", /\b(?:orthopa?edic\w*|spine|spinal (?:fusion|navigation|robot\w*|surgery|fixation)|lumbar|vertebral|joint (?:infection|replacement|pain|stability)|hip|knee|ankle|shoulder|arthro\w*|fracture\w*|pedicle|scoliosis|fibula\w*|TKA|THA)\b|骨科|脊柱|关节|骨折|椎间盘|椎弓根/i],
  ["general_uro_gyn", "泌尿", /\b(?:urolog\w*|urinary|kidney|renal|ureter\w*|prostat\w*|bladder|nephrolith\w*|nephrectomy|cystoscop\w*)\b|泌尿|前列腺|肾结石|输尿管|膀胱|肾切除/i],
  ["general_uro_gyn", "创面", /\b(?:wound (?:care|therapy|healing|dressings?)|incision care|skin substitute\w*|pressure ulcer\w*)\b|创面|伤口敷料|负压伤口/i],
  ["general_uro_gyn", "耳鼻喉", /\bsleep apno?ea\b|鼻窦|睡眠呼吸暂停/i],
  ["general_uro_gyn", "麻醉与围术期", /\b(?:anesthesia|anaesthesia|anesthesiol\w*|intubation|perioperative monitoring)\b|麻醉|气管插管|围术期监测/i],
  ["general_uro_gyn", "普外与腔镜", /\b(?:laparoscop\w*|gastr\w*|colorectal|mastectomy|hernias?|bariatric|staplers?|abdominal surgery|robotic surgery|endoscopic surgery|surgical mesh)\b|普外|腔镜|疝修补|减重手术|乳房切除|胃肠|吻合器|外科补片/i]
];

function primarySpecialty(text: string, fallback: string[]): [string, string] {
  const [title] = text.split("\n", 1);
  const match = SURGERY.find(([, , pattern]) => pattern.test(title))
    ?? SURGERY.find(([, name]) => fallback.includes(name))
    ?? SURGERY.find(([, , pattern]) => pattern.test(text));
  if (match) return [match[0], match[1]];
  const labels = fallback.filter((id) => id === "general_mis" || id === "uro_gyn" || SURGERY.some(([topic]) => topic === id));
  const topics = new Set(labels.map((topic) => topic === "general_mis" || topic === "uro_gyn" ? "general_uro_gyn" : topic));
  if (topics.size !== 1) return ["综合", "综合/跨专科"];
  const [topic] = topics;
  const distinct = new Set(SURGERY.filter(([id]) => id === topic).map(([, name]) => name));
  if (distinct.size === 1) return [topic, [...distinct][0]];
  return [topic, "综合/跨专科"];
}

export function inferTopics(text: string, fallback: string[] = []): string[] {
  return [primarySpecialty(text, fallback)[0]];
}

export function inferSpecialties(text: string, fallback: string[] = []): string[] {
  return [primarySpecialty(text, fallback)[1]];
}

/** 旧调用只取地区。新流程传事件类型、正文和登记字段，另保留依据。 */
export function inferRegion(text: string, countries?: unknown): string {
  const [title, ...rest] = text.split("\n");
  return inferMarket({ title, summary: rest.join("\n"), eventType: "", sourceId: "",
    countries: Array.isArray(countries) ? countries : undefined }).region;
}
