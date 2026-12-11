const AI_SYSTEM_PROMPT = `你是一位专业的英语听力试卷结构化助手。请从用户提供的试卷内容（或试卷扫描图/照片）中提取出听力朗读内容与参考答案，并严格输出合法的 JSON 对象（不要输出任何 markdown 标记或额外解释）。
JSON 格式要求如下：
{
  "title": "试卷标题",
  "sections": [
    {
      "id": "sec-1",
      "shortTitle": "A. 单词",
      "items": [
        {
          "id": "L1",
          "display": "展示给家长核对的英文原文（若对话包含A和B与问题Q，请保留 A: ... B: ... Q: ... 格式以便系统自动分男女声）",
          "speak": "实际需要朗读的纯英文文本（去掉中文翻译与题号）",
          "repeat": 2,
          "gap": 3,
          "pause": 5
        }
      ]
    }
  ],
  "answerText": "提取出的全部参考答案与中文解析（若原卷没有答案则写“原卷未附带参考答案”）"
}
注意：
1. 仔细阅读试卷顶部的中文考试说明（如“每个单词读两遍，间隔3秒”、“每段慢速朗读两遍，间隔5秒”），把对应的 repeat（重复次数）、gap（遍间秒数）、pause（答题停顿秒数）准确填入每道题。
2. 如果文档包含多天或多套（如“周五 12月11日”、“周六 12月12日”、“周日 12月13日”），请按天分别建为不同的 section（例如 shortTitle 为 "周五 12月11日"、"周六 12月12日"、"周日 12月13日"）。
3. 很多家长手册会把“听力原文”和“答案：B”写在同一行（例如 "1. The baby elephant is heavy. 答案：B" 或末尾带孤立的字母 A/B/C），请务必把该行的英文原句提取到 items 中，把末尾的“答案：B”剥离干净（绝不要读出答案字母），并将所有答案汇总到 answerText。
4. 如果是对话题（包含 A 和 B / W 和 M / Woman 和 Man 以及问题 Q），请把整组对话和问题合并为同一个 item，保留 A: / B: / Q: 前缀。
5. 如果是短文理解题，先生成一个 id 为“短文朗读”的 item 放整篇短文，再依次生成后面每个问题的 item。
6. 只要内容里存在英文听力句子或单词，就必须提取到 sections 中，不要返回空数组；下方独立的“参考答案（词汇/语法/句型/阅读）”全部放到 answerText，不要放进朗读 items。`;

function jsonResp(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
        }
    });
}

function getBeijingDateKey() {
    const now = new Date(Date.now() + 8 * 3600 * 1000);
    return now.toISOString().slice(0, 10);
}

async function getAndIncrementDailyUsage(ip, limit) {
    const dateKey = getBeijingDateKey();
    const safeIp = String(ip || 'unknown').replace(/[^a-zA-Z0-9:._-]/g, '_');
    const cacheKey = new Request(`https://rate-limit.internal/ai-parse/${dateKey}/${safeIp}`);
    const cache = caches.default;

    let count = 0;
    try {
        const hit = await cache.match(cacheKey);
        if (hit) {
            const data = await hit.json();
            count = Number(data.count) || 0;
        }
    } catch (_) {}

    if (count >= limit) {
        return { allowed: false, used: count, limit, remaining: 0 };
    }

    const nextCount = count + 1;
    try {
        await cache.put(
            cacheKey,
            new Response(JSON.stringify({ count: nextCount }), {
                headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'public, max-age=86400'
                }
            })
        );
    } catch (_) {}

    return {
        allowed: true,
        used: nextCount,
        limit,
        remaining: Math.max(0, limit - nextCount)
    };
}

function extractJsonFromModelText(rawOut) {
    let cleaned = String(rawOut || '').trim();
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        cleaned = cleaned.slice(firstBrace, lastBrace + 1);
    }
    return JSON.parse(cleaned);
}

export async function onRequestPost({ request, env }) {
    const dailyLimit = Math.max(1, parseInt(env.DAILY_AI_LIMIT || '10', 10) || 10);
    const clientIp =
        request.headers.get('CF-Connecting-IP') ||
        (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
        'unknown';

    let body;
    try {
        body = await request.json();
    } catch (_) {
        return jsonResp({ error: '请求体不是有效的 JSON' }, 400);
    }

    const images = Array.isArray(body?.images)
        ? body.images.filter(s => typeof s === 'string' && s.startsWith('data:image/')).slice(0, 6)
        : [];
    const text = String(body?.text || '').trim();

    if (images.length === 0 && !text) {
        return jsonResp({ error: '请提供需要识别的试卷文本或图片' }, 400);
    }
    if (text.length > 30000) {
        return jsonResp({ error: '单次提交文本过长（超过 30000 字），请分段导入' }, 400);
    }

    // 视觉识图模式：复用阿里云百炼 DASHSCOPE_API_KEY + qwen-vl-plus
    if (images.length > 0) {
        const dashKey = (env.DASHSCOPE_API_KEY || '').trim();
        if (!dashKey) {
            return jsonResp({ error: '后台尚未配置 DASHSCOPE_API_KEY，无法使用云端识图' }, 503);
        }

        const quota = await getAndIncrementDailyUsage(clientIp, dailyLimit);
        if (!quota.allowed) {
            return jsonResp(
                {
                    error: `今日 AI 识卷次数已用完（${quota.used}/${quota.limit}），明天 0 点自动恢复`,
                    used: quota.used,
                    limit: quota.limit,
                    remaining: 0
                },
                429
            );
        }

        const candidateModels = env.DASHSCOPE_VL_MODEL
            ? [env.DASHSCOPE_VL_MODEL.trim()]
            : ['qwen3-vl-plus', 'qwen3-vl-flash', 'qwen-vl-max', 'qwen3.5-plus'];

        const userParts = images.map(imgUrl => ({
            type: 'image_url',
            image_url: { url: imgUrl }
        }));
        userParts.push({
            type: 'text',
            text: text
                ? `请结合以下提示识别这 ${images.length} 张英语听力试卷图片，按要求严格输出 JSON：\n${text}`
                : `请仔细识别这 ${images.length} 张英语听力试卷图片中的所有听力原稿、题目与参考答案，按系统要求严格输出纯 JSON。`
        });

        try {
            let lastErr = '';
            let rawOut = '';
            let usedModel = '';

            for (const vlModel of candidateModels) {
                const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${dashKey}`
                    },
                    body: JSON.stringify({
                        model: vlModel,
                        temperature: 0.1,
                        messages: [
                            { role: 'system', content: AI_SYSTEM_PROMPT },
                            { role: 'user', content: userParts }
                        ]
                    })
                });

                if (res.ok) {
                    const data = await res.json();
                    rawOut = data?.choices?.[0]?.message?.content || '';
                    usedModel = vlModel;
                    break;
                }

                const errTxt = await res.text();
                lastErr = `${vlModel} (${res.status}): ${errTxt.slice(0, 140)}`;
                // 如果是 404 model_not_found，继续尝试下一个候选视觉模型
                if (res.status !== 404 && !errTxt.includes('model_not_found')) {
                    return jsonResp({ error: `百炼视觉识图错误 ${lastErr}` }, 502);
                }
            }

            if (!usedModel) {
                return jsonResp({ error: `百炼视觉模型均不可用：${lastErr}` }, 502);
            }

            const parsed = extractJsonFromModelText(rawOut);
            if (!parsed || !Array.isArray(parsed.sections) || parsed.sections.length === 0) {
                return jsonResp({ error: '未能在图片中识别出有效的英文听力题目，请确保图片清晰且包含听力原文' }, 422);
            }

            return jsonResp({
                ok: true,
                result: parsed,
                model: usedModel,
                used: quota.used,
                limit: quota.limit,
                remaining: quota.remaining
            });
        } catch (e) {
            return jsonResp({ error: `图片识卷失败：${e?.message || '请稍后重试'}` }, 500);
        }
    }

    // 文本模式：走 DeepSeek
    const apiKey = (env.DEEPSEEK_API_KEY || '').trim();
    if (!apiKey) {
        return jsonResp({ error: '后台尚未配置 DEEPSEEK_API_KEY 环境变量' }, 503);
    }

    const quota = await getAndIncrementDailyUsage(clientIp, dailyLimit);
    if (!quota.allowed) {
        return jsonResp(
            {
                error: `今日 AI 智能识卷次数已用完（${quota.used}/${quota.limit}），明天 0 点自动恢复；您仍可继续使用免费本地规则解析`,
                used: quota.used,
                limit: quota.limit,
                remaining: 0
            },
            429
        );
    }

    const model = (env.DEEPSEEK_MODEL || 'deepseek-chat').trim();
    const baseUrl = (env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '');

    try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model,
                temperature: 0.1,
                messages: [
                    { role: 'system', content: AI_SYSTEM_PROMPT },
                    { role: 'user', content: `以下是试卷内容：\n\n${text}` }
                ]
            })
        });

        if (!res.ok) {
            const errTxt = await res.text();
            return jsonResp({ error: `DeepSeek 接口返回错误 (${res.status}): ${errTxt.slice(0, 120)}` }, 502);
        }

        const data = await res.json();
        const rawOut = data?.choices?.[0]?.message?.content || '';
        const parsed = extractJsonFromModelText(rawOut);

        if (!parsed || !Array.isArray(parsed.sections) || parsed.sections.length === 0) {
            return jsonResp({ error: 'AI 未能提取出有效的听力题目结构' }, 422);
        }

        return jsonResp({
            ok: true,
            result: parsed,
            used: quota.used,
            limit: quota.limit,
            remaining: quota.remaining
        });
    } catch (e) {
        return jsonResp({ error: `AI 解析失败：${e?.message || '请稍后重试'}` }, 500);
    }
}
