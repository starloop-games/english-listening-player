function jsonResp(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
        }
    });
}

function getSbConfig(env) {
    const url = (env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const key = (env.SUPABASE_KEY || '').trim();
    if (!url || !key) return null;
    const headers = {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'User-Agent': 'english-listening-player-worker/1.0',
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
    };
    return { url, headers };
}

function sanitizeFamilyCode(raw) {
    const s = String(raw || '').trim();
    if (s.length < 2 || s.length > 64) return '';
    return s;
}

function generateShareCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < 6; i++) {
        out += chars[bytes[i] % chars.length];
    }
    return out;
}

export async function onRequestGet({ request, env }) {
    const sb = getSbConfig(env);
    if (!sb) {
        return jsonResp({ error: '后台尚未配置 SUPABASE_URL / SUPABASE_KEY 环境变量' }, 503);
    }

    const url = new URL(request.url);
    const shareCode = (url.searchParams.get('shareCode') || '').trim().toUpperCase();

    // 1. 按 6 位分享码领取单套试卷
    if (shareCode) {
        if (!/^[A-Z0-9]{4,12}$/.test(shareCode)) {
            return jsonResp({ error: '分享码格式不正确' }, 400);
        }
        try {
            const res = await fetch(
                `${sb.url}/rest/v1/listening_shares?code=eq.${encodeURIComponent(shareCode)}&limit=1`,
                { method: 'GET', headers: sb.headers }
            );
            if (!res.ok) {
            const errTxt = await res.text();
            throw new Error(`HTTP ${res.status} ${errTxt.slice(0, 120)}`);
        }
            const rows = await res.json();
            if (!Array.isArray(rows) || rows.length === 0) {
                return jsonResp({ error: '未找到该分享码对应的试卷，请核对是否输错' }, 404);
            }
            const row = rows[0];
            return jsonResp({
                ok: true,
                exam: {
                    id: `shared-${shareCode}-${Date.now()}`,
                    title: row.title,
                    sourceType: `分享码 ${shareCode}`,
                    createdAt: Number(row.created_at) || Date.now(),
                    isDefault: false,
                    cloudSynced: false,
                    sections: row.payload?.sections || [],
                    answerText: row.payload?.answerText || '暂无参考答案'
                }
            });
        } catch (e) {
            return jsonResp({ error: `读取分享试卷失败：${e?.message || '请检查 Supabase 建表'}` }, 502);
        }
    }

    // 2. 按家庭口令拉取该家庭专属题库
    const familyCode = sanitizeFamilyCode(url.searchParams.get('familyCode'));
    if (!familyCode) {
        return jsonResp({ error: '请提供 2~64 位的家庭口令' }, 400);
    }

    try {
        const res = await fetch(
            `${sb.url}/rest/v1/listening_exams?family_code=eq.${encodeURIComponent(familyCode)}&order=created_at.desc`,
            { method: 'GET', headers: sb.headers }
        );
        if (!res.ok) {
            const errTxt = await res.text();
            throw new Error(`HTTP ${res.status} ${errTxt.slice(0, 120)}`);
        }
        const rows = await res.json();
        const exams = (Array.isArray(rows) ? rows : [])
            .filter(r => r && r.id && r.payload && Array.isArray(r.payload.sections))
            .map(r => ({
                id: r.id,
                title: r.title,
                sourceType: r.source_type || '云端试卷',
                createdAt: Number(r.created_at) || Date.now(),
                isDefault: false,
                cloudSynced: true,
                sections: r.payload.sections,
                answerText: r.payload.answerText || '暂无参考答案'
            }));
        return jsonResp({ ok: true, exams });
    } catch (e) {
        return jsonResp({ error: `拉取云端题库失败：${e?.message || '请稍后重试'}` }, 502);
    }
}

export async function onRequestPost({ request, env }) {
    const sb = getSbConfig(env);
    if (!sb) {
        return jsonResp({ error: '后台尚未配置 SUPABASE_URL / SUPABASE_KEY 环境变量' }, 503);
    }

    const url = new URL(request.url);
    const action = url.searchParams.get('action') || '';

    let body;
    try {
        body = await request.json();
    } catch (_) {
        return jsonResp({ error: '请求体不是有效的 JSON' }, 400);
    }

    // 1. 生成单套试卷 6 位分享码（供其他家庭自由选择是否导入）
    if (action === 'share') {
        const exam = body?.exam;
        if (!exam || !exam.title || !Array.isArray(exam.sections) || exam.sections.length === 0) {
            return jsonResp({ error: '试卷数据不完整，无法生成分享码' }, 400);
        }
        const code = generateShareCode();
        const row = {
            code,
            title: String(exam.title).slice(0, 120),
            created_at: Date.now(),
            payload: {
                sections: exam.sections,
                answerText: exam.answerText || '暂无参考答案'
            }
        };
        try {
            const res = await fetch(`${sb.url}/rest/v1/listening_shares`, {
                method: 'POST',
                headers: sb.headers,
                body: JSON.stringify(row)
            });
            if (!res.ok) {
                const errTxt = await res.text();
                return jsonResp({ error: `生成分享码失败 (${res.status})：${errTxt.slice(0, 100)}` }, 502);
            }
            return jsonResp({ ok: true, shareCode: code });
        } catch (e) {
            return jsonResp({ error: `生成分享码失败：${e?.message || '网络异常'}` }, 502);
        }
    }

    // 2. 保存/更新家庭私有试卷
    const familyCode = sanitizeFamilyCode(body?.familyCode);
    const exam = body?.exam;
    if (!familyCode) {
        return jsonResp({ error: '请提供 2~64 位的家庭口令' }, 400);
    }
    if (!exam || !exam.id || !exam.title || !Array.isArray(exam.sections)) {
        return jsonResp({ error: '试卷数据格式不正确' }, 400);
    }

    const row = {
        id: String(exam.id).slice(0, 80),
        family_code: familyCode,
        title: String(exam.title).slice(0, 120),
        created_at: Number(exam.createdAt) || Date.now(),
        source_type: String(exam.sourceType || '导入').slice(0, 40),
        payload: {
            sections: exam.sections,
            answerText: exam.answerText || '暂无参考答案'
        }
    };

    try {
        const res = await fetch(`${sb.url}/rest/v1/listening_exams`, {
            method: 'POST',
            headers: sb.headers,
            body: JSON.stringify(row)
        });
        if (!res.ok) {
            const errTxt = await res.text();
            return jsonResp({ error: `保存云端失败 (${res.status})：${errTxt.slice(0, 100)}` }, 502);
        }
        return jsonResp({ ok: true });
    } catch (e) {
        return jsonResp({ error: `保存云端失败：${e?.message || '网络异常'}` }, 502);
    }
}

export async function onRequestDelete({ request, env }) {
    const sb = getSbConfig(env);
    if (!sb) {
        return jsonResp({ error: '后台尚未配置 SUPABASE_URL / SUPABASE_KEY 环境变量' }, 503);
    }

    const url = new URL(request.url);
    const familyCode = sanitizeFamilyCode(url.searchParams.get('familyCode'));
    const examId = (url.searchParams.get('id') || '').trim();
    if (!familyCode || !examId) {
        return jsonResp({ error: '缺少家庭口令或试卷 ID' }, 400);
    }

    try {
        const res = await fetch(
            `${sb.url}/rest/v1/listening_exams?id=eq.${encodeURIComponent(examId)}&family_code=eq.${encodeURIComponent(familyCode)}`,
            { method: 'DELETE', headers: sb.headers }
        );
        if (!res.ok) {
            const errTxt = await res.text();
            throw new Error(`HTTP ${res.status} ${errTxt.slice(0, 120)}`);
        }
        return jsonResp({ ok: true });
    } catch (e) {
        return jsonResp({ error: `删除云端试卷失败：${e?.message || '网络异常'}` }, 502);
    }
}
