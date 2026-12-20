// 列出 .env 里配置的模型服务当前可用的模型名，用于核对 config/models.json。
// 用法：npm run models:list
const services = [
  { name: "DeepSeek", base: process.env.DEEPSEEK_BASE_URL, key: process.env.DEEPSEEK_API_KEY },
  { name: "Kimi", base: process.env.KIMI_BASE_URL, key: process.env.KIMI_API_KEY },
];
for (const s of services) {
  if (!s.base || !s.key) { console.log(`${s.name}：.env 里没有填写地址或密钥，跳过`); continue; }
  try {
    const res = await fetch(`${s.base.replace(/\/$/, "")}/models`, { headers: { authorization: `Bearer ${s.key}` }, signal: AbortSignal.timeout(20_000) });
    const json = await res.json() as { data?: Array<{ id: string }> };
    console.log(`${s.name}（HTTP ${res.status}）：${json.data?.map((m) => m.id).join("、") ?? JSON.stringify(json).slice(0, 200)}`);
  } catch (err) {
    console.log(`${s.name}：请求失败 ${(err as Error).message}`);
  }
}
