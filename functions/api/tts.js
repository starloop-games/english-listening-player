function escapeXml(str) {
    return String(str || '').replace(/[<>&'"]/g, ch => ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        "'": '&apos;',
        '"': '&quot;'
    }[ch]));
}

function pickAzureVoice(mode, role) {
    const m = (mode || 'role').toLowerCase();
    const r = (role || 'N').toUpperCase();
    if (m === 'uk') {
        return r === 'M'
            ? { lang: 'en-GB', voice: 'en-GB-RyanNeural' }
            : { lang: 'en-GB', voice: 'en-GB-SoniaNeural' };
    }
    if (m === 'us') {
        return r === 'M'
            ? { lang: 'en-US', voice: 'en-US-GuyNeural' }
            : { lang: 'en-US', voice: 'en-US-JennyNeural' };
    }
    if (r === 'M') return { lang: 'en-US', voice: 'en-US-GuyNeural' };
    if (r === 'F') return { lang: 'en-US', voice: 'en-US-JennyNeural' };
    return { lang: 'en-US', voice: 'en-US-AriaNeural' };
}

function pickDashScopeVoice(mode, role) {
    const m = (mode || 'role').toLowerCase();
    const r = (role || 'N').toUpperCase();
    // 阿里云百炼 qwen3-tts-flash 高清英文男女音色
    if (m === 'uk') {
        return r === 'M' ? 'Ryan' : 'Serena';
    }
    if (m === 'us') {
        return r === 'M' ? 'Ethan' : 'Cherry';
    }
    // 男女分角色默认模式：女声 Cherry，男声 Ethan，旁白/短文 Serena
    if (r === 'M') return 'Ethan';
    if (r === 'F') return 'Cherry';
    return 'Serena';
}

function formatSsmlRate(rateRaw) {
    const num = parseFloat(rateRaw);
    if (!Number.isFinite(num)) return '-8%';
    const clamped = Math.max(0.6, Math.min(1.25, num));
    const pct = Math.round((clamped - 1) * 100);
    return `${pct >= 0 ? '+' : ''}${pct}%`;
}

async function synthesizeWithAzure(env, text, mode, role, rate) {
    const key = (env.AZURE_SPEECH_KEY || '').trim();
    const region = (env.AZURE_SPEECH_REGION || '').trim();
    const { lang, voice } = pickAzureVoice(mode, role);
    const rateStr = formatSsmlRate(rate);
    const ssml = `<speak version="1.0" xml:lang="${lang}"><voice name="${voice}"><prosody rate="${rateStr}">${escapeXml(text)}</prosody></voice></speak>`;
    const endpoint = `https://${encodeURIComponent(region)}.tts.speech.microsoft.com/cognitiveservices/v1`;

    const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Ocp-Apim-Subscription-Key': key,
            'Content-Type': 'application/ssml+xml',
            'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
            'User-Agent': 'english-listening-player/1.0'
        },
        body: ssml
    });
    if (!res.ok) {
        const errTxt = await res.text();
        throw new Error(`Azure TTS HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
    }
    return {
        buffer: await res.arrayBuffer(),
        contentType: 'audio/mpeg',
        voice
    };
}

async function synthesizeWithDashScope(env, text, mode, role) {
    const key = (env.DASHSCOPE_API_KEY || '').trim();
    const model = (env.DASHSCOPE_TTS_MODEL || 'qwen3-tts-flash').trim();
    const voice = pickDashScopeVoice(mode, role);
    const endpoint = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

    const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${key}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            model,
            input: {
                text,
                voice,
                language_type: 'English'
            }
        })
    });
    if (!res.ok) {
        const errTxt = await res.text();
        throw new Error(`DashScope TTS HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
    }
    const data = await res.json();
    const audioUrl = data?.output?.audio?.url;
    if (!audioUrl) {
        throw new Error(`DashScope TTS 未返回音频链接: ${JSON.stringify(data).slice(0, 120)}`);
    }
    const audioRes = await fetch(audioUrl);
    if (!audioRes.ok) {
        throw new Error(`下载音频文件失败 HTTP ${audioRes.status}`);
    }
    return {
        buffer: await audioRes.arrayBuffer(),
        contentType: audioRes.headers.get('Content-Type') || 'audio/wav',
        voice
    };
}

export async function onRequestGet({ request, env }) {
    const hasAzure = Boolean(env.AZURE_SPEECH_KEY && env.AZURE_SPEECH_REGION);
    const hasDashScope = Boolean(env.DASHSCOPE_API_KEY && env.DASHSCOPE_API_KEY.trim().length > 5);

    if (!hasAzure && !hasDashScope) {
        return new Response(JSON.stringify({ error: 'TTS_NOT_CONFIGURED' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }

    const url = new URL(request.url);
    const text = (url.searchParams.get('text') || '').trim();
    const mode = (url.searchParams.get('mode') || 'role').trim();
    const role = (url.searchParams.get('role') || 'N').trim();
    const rate = (url.searchParams.get('rate') || '0.9').trim();

    if (!text || text.length > 500) {
        return new Response(JSON.stringify({ error: 'Invalid text length' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }

    // 1. 先查 Cloudflare 30 天边缘缓存（重听第 2/3 遍秒开且 0 消耗）
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    try {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
    } catch (_) {}

    try {
        const result = hasAzure
            ? await synthesizeWithAzure(env, text, mode, role, rate)
            : await synthesizeWithDashScope(env, text, mode, role);

        const resp = new Response(result.buffer, {
            status: 200,
            headers: {
                'Content-Type': result.contentType,
                'Cache-Control': 'public, max-age=2592000',
                'X-TTS-Voice': result.voice
            }
        });

        try {
            await cache.put(cacheKey, resp.clone());
        } catch (_) {}

        return resp;
    } catch (e) {
        return new Response(JSON.stringify({ error: e?.message || 'TTS synthesis failed' }), {
            status: 502,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }
}
