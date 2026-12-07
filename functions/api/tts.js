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
        if (r === 'M') return { lang: 'en-GB', voice: 'en-GB-RyanNeural' };
        return { lang: 'en-GB', voice: 'en-GB-SoniaNeural' };
    }
    if (m === 'us') {
        if (r === 'M') return { lang: 'en-US', voice: 'en-US-GuyNeural' };
        return { lang: 'en-US', voice: 'en-US-JennyNeural' };
    }
    // 男女分角色默认模式：女声 Jenny，男声 Guy，旁白/短文 Aria
    if (r === 'M') return { lang: 'en-US', voice: 'en-US-GuyNeural' };
    if (r === 'F') return { lang: 'en-US', voice: 'en-US-JennyNeural' };
    return { lang: 'en-US', voice: 'en-US-AriaNeural' };
}

function formatSsmlRate(rateRaw) {
    const num = parseFloat(rateRaw);
    if (!Number.isFinite(num)) return '-8%';
    const clamped = Math.max(0.6, Math.min(1.25, num));
    const pct = Math.round((clamped - 1) * 100);
    return `${pct >= 0 ? '+' : ''}${pct}%`;
}

export async function onRequestGet({ request, env }) {
    const key = (env.AZURE_SPEECH_KEY || '').trim();
    const region = (env.AZURE_SPEECH_REGION || '').trim();
    if (!key || !region) {
        return new Response(JSON.stringify({ error: 'AZURE_TTS_NOT_CONFIGURED' }), {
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

    // 1. 先查 Cloudflare 边缘缓存（重听第 2/3 遍秒开，且 0 额度消耗）
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    try {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
    } catch (_) {}

    const { lang, voice } = pickAzureVoice(mode, role);
    const rateStr = formatSsmlRate(rate);
    const ssml = `<speak version="1.0" xml:lang="${lang}"><voice name="${voice}"><prosody rate="${rateStr}">${escapeXml(text)}</prosody></voice></speak>`;

    const endpoint = `https://${encodeURIComponent(region)}.tts.speech.microsoft.com/cognitiveservices/v1`;
    try {
        const azureRes = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Ocp-Apim-Subscription-Key': key,
                'Content-Type': 'application/ssml+xml',
                'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
                'User-Agent': 'english-listening-player/1.0'
            },
            body: ssml
        });

        if (!azureRes.ok) {
            const errTxt = await azureRes.text();
            return new Response(
                JSON.stringify({ error: `Azure TTS HTTP ${azureRes.status}: ${errTxt.slice(0, 100)}` }),
                {
                    status: 502,
                    headers: { 'Content-Type': 'application/json; charset=utf-8' }
                }
            );
        }

        const audioBuf = await azureRes.arrayBuffer();
        const resp = new Response(audioBuf, {
            status: 200,
            headers: {
                'Content-Type': 'audio/mpeg',
                'Cache-Control': 'public, max-age=2592000',
                'X-TTS-Voice': voice
            }
        });

        try {
            await cache.put(cacheKey, resp.clone());
        } catch (_) {}

        return resp;
    } catch (e) {
        return new Response(JSON.stringify({ error: `Azure TTS error: ${e?.message || 'network'}` }), {
            status: 502,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }
}
